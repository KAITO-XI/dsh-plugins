/**
 * Write / network tools for the `@local/dsh-git` plugin.
 *
 * Every tool here mutates the repository (index, refs, working tree) or talks
 * to a remote, so each one follows the contract rules:
 * - destructive variants are gated behind `requireConfirm(args.confirm, …)` and
 *   the guard runs *before* the first mutating git call;
 * - network calls use `TIMEOUT_NETWORK` / `TIMEOUT_CLONE` and translate git
 *   stderr (auth failures, rejected pushes, missing upstreams) into an
 *   actionable message;
 * - results report what changed plus the new state (branch/HEAD/counts) instead
 *   of a bare `ok`;
 * - nothing is logged: `console.log` would corrupt the MCP stdio frame.
 *
 * `lib/git.mjs` is the frozen shared runtime and is imported read-only. Helpers
 * that only the write tools need live in this module.
 *
 * @module @local/dsh-git/lib/tools-write
 */
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'

import {
  GitError,
  TIMEOUT_CLONE,
  TIMEOUT_LOCAL,
  TIMEOUT_NETWORK,
  baseDirectory,
  clampNumber,
  defineGitTool,
  gitOrThrow,
  maskUrl,
  normalizeInputPath,
  parsePorcelainStatus,
  requireConfirm,
  resolveRepo,
  runGit,
  truncate,
} from './git.mjs'

/** Shared `path` property description (contract §3, verbatim). */
const REPO_PATH_DESCRIPTION = 'Repository path (defaults to the workspace root). Accepts a directory inside the repo.'

/** Property schema for the standard `path` argument. */
const REPO_PATH_PROPERTY = { type: 'string', description: REPO_PATH_DESCRIPTION }

/** Property schema for the explicit destructive-operation acknowledgement. */
const CONFIRM_PROPERTY = {
  type: 'boolean',
  description: 'Must be true to execute a destructive variant of this action; ignored otherwise.',
}

// ---------------------------------------------------------------------------
// Small argument helpers
// ---------------------------------------------------------------------------

/**
 * Reject a positional value that git would read as an option.
 *
 * Refs, branch/tag/remote names, patterns, URLs, and clone targets are placed
 * in argv without a `--` separator (git does not accept one there), so a value
 * starting with `-` could smuggle an option such as `--force` (bypassing the
 * confirm gate) or `--upload-pack=<cmd>` (executing a program). Commit and
 * stash messages are exempt: they are passed through `-m`, which always takes
 * the next token verbatim.
 *
 * @param {string|null} value Trimmed argument value.
 * @param {string} tool Tool name used as the error prefix.
 * @param {string} key Argument name.
 * @returns {string|null} The value, unchanged.
 */
function positional(value, tool, key) {
  if (typeof value === 'string' && value.startsWith('-')) {
    throw new GitError(
      `${tool}: ${key} must not start with "-" (git would parse it as an option): ${JSON.stringify(value)}. `
      + 'Pass the plain ref/name/path, e.g. "main" or "origin/main".',
    )
  }
  return value
}

/**
 * Read a required non-empty string argument.
 * @param {unknown} value Raw argument.
 * @param {string} tool Tool name used as the error prefix.
 * @param {string} key Argument name.
 * @param {string} [hint] Extra guidance shown on failure.
 * @returns {string} Trimmed value.
 */
function requiredString(value, tool, key, hint) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new GitError(`${tool}: ${key} is required.${hint === undefined ? '' : ` ${hint}`}`)
  }
  return positional(value.trim(), tool, key)
}

/**
 * Read an optional non-empty string argument.
 * @param {unknown} value Raw argument.
 * @param {{ allowLeadingDash?: boolean, tool?: string, key?: string }} [options]
 *   `allowLeadingDash` is only for values delivered through `-m` (messages).
 * @returns {string|null} Trimmed value or null.
 */
function optionalString(value, options = {}) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '') return null
  if (options.allowLeadingDash === true) return trimmed
  return positional(trimmed, options.tool ?? 'git', options.key ?? 'value')
}

/**
 * Render a filesystem path with forward slashes for model-facing output.
 * @param {string} value Absolute or relative path.
 * @returns {string} Path with `/` separators.
 */
function toPosixPath(value) {
  return value.replaceAll('\\', '/')
}

/**
 * Normalize the `paths` argument (string array) into a clean list.
 * @param {unknown} value Raw argument.
 * @returns {string[]} Trimmed, non-empty pathspecs.
 */
function toPathList(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed !== '') seen.add(trimmed)
  }
  return [...seen]
}

/**
 * Read an optional positive integer argument.
 * @param {unknown} value Raw argument.
 * @returns {number|null} Truncated positive integer or null.
 */
function optionalPositiveInteger(value) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0) return null
  return Math.trunc(parsed)
}

/**
 * Mask credential-looking segments anywhere in a text block.
 * @param {string} text Free-form git output.
 * @returns {string} Text with URL userinfo replaced by `***`.
 */
function maskText(text) {
  return maskUrl(text ?? '')
}

/**
 * Keep the first `limit` non-empty lines of a text block.
 * @param {string} text Raw text.
 * @param {number} limit Maximum lines.
 * @returns {string[]} Trimmed lines.
 */
function textLines(text, limit) {
  const lines = (text ?? '').split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => line.trim() !== '')
  return lines.slice(0, limit)
}

// ---------------------------------------------------------------------------
// Repository inspection helpers
// ---------------------------------------------------------------------------

/**
 * Run git inside a directory that is not (yet) a repository.
 * @param {string} directory Absolute directory that already exists.
 * @param {string[]} args Argument vector.
 * @param {{ timeout?: number }} [options] Execution options.
 * @returns {Promise<{ code: number, stdout: string, stderr: string, timedOut?: boolean }>} Outcome.
 */
async function runGitIn(directory, args, options = {}) {
  return runGit({ root: directory }, args, { timeout: options.timeout ?? TIMEOUT_LOCAL })
}

/**
 * Read and parse `git status --porcelain=v1 -b -z`.
 * @param {{ root: string }} repo Resolved repository.
 * @returns {Promise<{ branch: ReturnType<typeof parsePorcelainStatus>['branch'], entries: ReturnType<typeof parsePorcelainStatus>['entries'] }>} Parsed status.
 */
async function readStatus(repo) {
  const result = await runGit(repo, ['status', '--porcelain=v1', '-b', '-z'], { timeout: TIMEOUT_LOCAL })
  if (result.code !== 0) return { branch: null, entries: [] }
  return parsePorcelainStatus(result.stdout)
}

/**
 * Whether a merge is in progress (`MERGE_HEAD` exists).
 * @param {{ root: string }} repo Resolved repository.
 * @returns {Promise<boolean>} True during an unresolved merge.
 */
async function isMergeInProgress(repo) {
  const result = await runGit(repo, ['rev-parse', '--verify', '-q', 'MERGE_HEAD'], { timeout: TIMEOUT_LOCAL })
  return result.code === 0
}

/**
 * Paths of files git currently reports as unmerged.
 * @param {{ root: string }} repo Resolved repository.
 * @returns {Promise<string[]>} Conflicted paths.
 */
async function conflictPaths(repo) {
  const diff = await runGit(repo, ['diff', '--name-only', '--diff-filter=U'], { timeout: TIMEOUT_LOCAL })
  const fromDiff = diff.code === 0
    ? diff.stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '')
    : []
  if (fromDiff.length > 0) return fromDiff
  const status = await readStatus(repo)
  return status.entries.filter(isConflictEntry).map((entry) => entry.path)
}

/**
 * Whether one porcelain entry represents an unmerged path.
 * @param {{ index: string, worktree: string }} entry Porcelain entry.
 * @returns {boolean} True for UU/AA/DD/AU/UA/DU/UD.
 */
function isConflictEntry(entry) {
  if (entry.index === 'U' || entry.worktree === 'U') return true
  if (entry.index === 'A' && entry.worktree === 'A') return true
  if (entry.index === 'D' && entry.worktree === 'D') return true
  return false
}

/**
 * Paths that are staged in the index.
 * @param {{ entries: Array<{ index: string, path: string }> }} status Parsed status.
 * @returns {Set<string>} Staged paths.
 */
function stagedPathSet(status) {
  const set = new Set()
  for (const entry of status.entries) {
    if (entry.index === ' ' || entry.index === '?') continue
    set.add(entry.path)
  }
  return set
}

/**
 * Paths that have unstaged working-tree edits (untracked files excluded).
 * @param {{ entries: Array<{ index: string, worktree: string, path: string }> }} status Parsed status.
 * @returns {Set<string>} Dirty paths.
 */
function dirtyPathSet(status) {
  const set = new Set()
  for (const entry of status.entries) {
    if (entry.index === '?') continue
    if (entry.worktree !== ' ') set.add(entry.path)
  }
  return set
}

/**
 * One-line change counts, e.g. `2 staged · 1 unstaged · 0 untracked`.
 * @param {{ entries: Array<{ index: string, worktree: string }> }} status Parsed status.
 * @returns {string} Counts.
 */
function describeChanges(status) {
  let staged = 0
  let unstaged = 0
  let untracked = 0
  let conflicted = 0
  for (const entry of status.entries) {
    if (typeof entry.index !== 'string' || typeof entry.worktree !== 'string') continue
    if (entry.index === '?' && entry.worktree === '?') {
      untracked += 1
      continue
    }
    if (isConflictEntry(entry)) {
      conflicted += 1
      continue
    }
    if (entry.index !== ' ') staged += 1
    if (entry.worktree !== ' ') unstaged += 1
  }
  const extra = conflicted > 0 ? ` · ${conflicted} conflicted` : ''
  return `${staged} staged · ${unstaged} unstaged · ${untracked} untracked${extra}`
}

/**
 * One-line branch/tracking summary.
 * @param {{ branch: null | { head: string, upstream: string|null, ahead: number, behind: number, detached: boolean } }} status Parsed status.
 * @returns {string} e.g. `branch: main · upstream origin/main · ahead 1, behind 0`.
 */
function describeBranch(status) {
  const branch = status.branch
  if (branch === null || branch === undefined) return 'branch: unknown'
  const name = `${branch.head}${branch.detached === true ? ' (detached)' : ''}`
  if (branch.upstream === null || branch.upstream === undefined) return `branch: ${name} · no upstream`
  const delta = branch.ahead === 0 && branch.behind === 0
    ? 'in sync'
    : `ahead ${branch.ahead}, behind ${branch.behind}`
  return `branch: ${name} · upstream ${branch.upstream} · ${delta}`
}

/**
 * One-line HEAD summary with change counts.
 * @param {{ branch: null | { head: string, detached: boolean }, entries: Array<{ index: string, worktree: string }> }} status Parsed status.
 * @returns {string} e.g. `HEAD: main · 2 staged · 1 unstaged · 0 untracked`.
 */
function describeHead(status) {
  const branch = status.branch
  const name = branch === null || branch === undefined
    ? 'unknown'
    : `${branch.head}${branch.detached === true ? ' (detached)' : ''}`
  return `HEAD: ${name} · ${describeChanges(status)}`
}

/**
 * `<shortsha> <subject>` for a ref, or null when it does not resolve.
 * @param {{ root: string }} repo Resolved repository.
 * @param {string} [ref] Revision, default `HEAD`.
 * @returns {Promise<string|null>} Summary line.
 */
async function commitSummary(repo, ref = 'HEAD') {
  const result = await runGit(repo, ['show', '-s', '--format=%h %s', ref], { timeout: TIMEOUT_LOCAL })
  if (result.code !== 0) return null
  const line = result.stdout.replace(/\r?\n$/, '').trim()
  return line === '' ? null : line
}

/**
 * Short SHA of a ref, or null when it does not resolve.
 * @param {{ root: string }} repo Resolved repository.
 * @param {string} [ref] Revision, default `HEAD`.
 * @returns {Promise<string|null>} Abbreviated SHA.
 */
async function shortSha(repo, ref = 'HEAD') {
  const result = await runGit(repo, ['rev-parse', '--short', ref], { timeout: TIMEOUT_LOCAL })
  return result.code === 0 ? result.stdout.trim() : null
}

/**
 * Configured URL of a remote, or null when it does not exist.
 * @param {{ root: string }} repo Resolved repository.
 * @param {string} name Remote name.
 * @returns {Promise<string|null>} Remote URL.
 */
async function remoteUrl(repo, name) {
  const result = await runGit(repo, ['remote', 'get-url', name], { timeout: TIMEOUT_LOCAL })
  return result.code === 0 ? result.stdout.trim() : null
}

/**
 * Number of files changed between two revisions.
 * @param {{ root: string }} repo Resolved repository.
 * @param {string} from Base revision.
 * @param {string} to Target revision.
 * @returns {Promise<number|null>} File count or null when the range is invalid.
 */
async function countChangedFiles(repo, from, to) {
  const result = await runGit(repo, ['diff', '--name-only', from, to], { timeout: TIMEOUT_LOCAL })
  if (result.code !== 0) return null
  return result.stdout.split(/\r?\n/).filter((line) => line.trim() !== '').length
}

// ---------------------------------------------------------------------------
// Network failure translation
// ---------------------------------------------------------------------------

/** Lower-case substrings that mean "the remote wants credentials". */
const AUTH_FAILURE_MARKERS = [
  'could not read username',
  'could not read password',
  'terminal prompts disabled',
  'authentication failed',
  'invalid username or password',
  'permission denied (publickey',
  'permission denied (publickey)',
  'access denied',
  'invalid credentials',
  'invalid credential',
  'http 401',
  'http 403',
  'http 407',
]

/** Lower-case substrings that mean "the remote is not reachable / not a repo". */
const UNREACHABLE_MARKERS = [
  'does not appear to be a git repository',
  'repository not found',
  'could not read from remote repository',
  'no such file or directory',
  'does not exist',
  'could not resolve host',
  'connection refused',
  'connection timed out',
  'unable to access',
]

/**
 * Whether git output looks like an authentication failure.
 * @param {string} text git stderr/stdout.
 * @returns {boolean} True when credentials were missing.
 */
function looksLikeAuthFailure(text) {
  const lower = text.toLowerCase()
  return AUTH_FAILURE_MARKERS.some((marker) => lower.includes(marker))
}

/**
 * Whether git output looks like an unreachable remote.
 * @param {string} text git stderr/stdout.
 * @returns {boolean} True when the remote cannot be reached.
 */
function looksLikeUnreachableRemote(text) {
  const lower = text.toLowerCase()
  return UNREACHABLE_MARKERS.some((marker) => lower.includes(marker))
}

/**
 * Translate a failed network git call into an actionable `GitError`.
 * @param {string} tool Tool name used as the error prefix.
 * @param {string} what Short action description (e.g. `fetch from origin`).
 * @param {string} remote Remote URL or name, used in the message.
 * @param {{ code: number, stdout: string, stderr: string, timedOut?: boolean }} result Failure outcome.
 * @param {number} timeoutMs Timeout that applied to the call.
 * @returns {GitError} Error to throw.
 */
function networkFailure(tool, what, remote, result, timeoutMs) {
  const detail = maskText([result.stderr, result.stdout]
    .map((part) => (typeof part === 'string' ? part.trim() : ''))
    .filter((part) => part !== '')
    .join('\n'))
  const label = `${tool}: ${what}`
  const shownRemote = maskText(remote)
  if (result.timedOut === true) {
    return new GitError(
      `${label} timed out after ${Math.round(timeoutMs / 1000)}s and was killed. `
      + `Check that ${shownRemote} is reachable (VPN/proxy, host name, credentials) and retry. `
      + `git said: ${detail || 'no output'}`,
      { detail },
    )
  }
  if (looksLikeAuthFailure(detail)) {
    return new GitError(
      `${label} failed: ${shownRemote} requires credentials and interactive prompts are disabled `
      + '(GIT_TERMINAL_PROMPT=0 / GCM_INTERACTIVE=never). '
      + 'Fix: configure a credential helper (git config --global credential.helper manager), '
      + 'or use an SSH remote with a key loaded in ssh-agent, then retry. '
      + `git said: ${detail}`,
      { detail },
    )
  }
  if (/no upstream branch|has no upstream/i.test(detail)) {
    return new GitError(
      `${label} failed: the current branch has no upstream branch. `
      + 'Retry with setUpstream: true (adds --set-upstream) or pass branch: "<name>". '
      + `git said: ${detail}`,
      { detail },
    )
  }
  if (/stale info/i.test(detail)) {
    return new GitError(
      `${label} failed: --force-with-lease was rejected because the remote-tracking ref is stale. `
      + 'Run git_sync with action: "fetch" to refresh the remote-tracking refs, then retry the forced push. '
      + `git said: ${detail}`,
      { detail },
    )
  }
  if (/\[rejected\]|non-fast-forward|fetch first/i.test(detail)) {
    return new GitError(
      `${label} failed: the remote rejected the update because it is not a fast-forward. `
      + 'Fix: run git_sync with action: "pull" (or action: "fetch") first, integrate the remote commits, then push again. '
      + `git said: ${detail}`,
      { detail },
    )
  }
  if (looksLikeUnreachableRemote(detail)) {
    return new GitError(
      `${label} failed: ${shownRemote} is not reachable or is not a git repository. `
      + 'Check the URL with git_remote action: "list", then fix it with git_remote action: "set-url". '
      + `git said: ${detail}`,
      { detail },
    )
  }
  return new GitError(`${label} failed${detail === '' ? ` (exit code ${result.code})` : `: ${detail}`}`, { detail })
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

/**
 * Build the 12 write / network tool definitions.
 * @returns {object[]} Tool definitions accepted by `ctx.tools.register`.
 */
export function createWriteTools() {
  return [
    // -----------------------------------------------------------------------
    // git_stage
    // -----------------------------------------------------------------------
    defineGitTool({
      name: 'git_stage',
      description:
        'Stage working-tree changes into the git index (git add -A / -u / -- <paths>), or unstage them with '
        + 'unstage: true. Use it before git_commit, or to review what would be committed.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: REPO_PATH_PROPERTY,
          paths: {
            type: 'array',
            items: { type: 'string' },
            description: 'Pathspecs to stage (or unstage), relative to the repository root.',
          },
          all: { type: 'boolean', description: 'Stage every change including untracked files (git add -A).' },
          update: { type: 'boolean', description: 'Stage modifications and deletions of already tracked files only (git add -u).' },
          unstage: { type: 'boolean', description: 'Unstage instead of stage (git reset). Combine with paths or all: true.' },
        },
        required: [],
      },
      async execute(args) {
        const repo = await resolveRepo(baseDirectory(args))
        const paths = toPathList(args.paths)
        const stageAll = args.all === true
        const update = args.update === true
        const unstage = args.unstage === true
        if (unstage && stageAll) {
          throw new GitError('git_stage: unstage and all are mutually exclusive. Pass paths with unstage: true to unstage specific files; to unstage everything at once use git_reset with mode: "mixed".')
        }
        if (!unstage && paths.length === 0 && !stageAll && !update) {
          throw new GitError('git_stage: nothing to stage. Pass paths: ["<path>"], or all: true to stage every change, or update: true to stage tracked files only.')
        }
        if (unstage && paths.length === 0 && !stageAll) {
          throw new GitError('git_stage: unstage needs paths: ["<path>"], or all: true to unstage every staged path.')
        }

        const before = await readStatus(repo)

        if (unstage) {
          // `git reset -q HEAD -- <paths>` also works on an unborn branch (no commit yet).
          const argv = paths.length > 0 ? ['reset', '-q', 'HEAD', '--', ...paths] : ['reset', '-q']
          const result = await runGit(repo, argv, { timeout: TIMEOUT_LOCAL })
          if (result.code !== 0) {
            const detail = (result.stderr || result.stdout).trim()
            throw new GitError(
              `git_stage: failed to unstage${paths.length > 0 ? ` ${paths.join(', ')}` : ' everything'}: ${detail || `exit code ${result.code}`}`,
              { detail },
            )
          }
          const after = await readStatus(repo)
          const stillStaged = stagedPathSet(after)
          const released = [...stagedPathSet(before)].filter((entry) => !stillStaged.has(entry))
          const lines = [`unstaged: ${released.length} path(s)`]
          for (const entry of released.slice(0, 200)) lines.push(`- ${entry}`)
          if (released.length > 200) lines.push(`… ${released.length - 200} more`)
          if (released.length === 0) lines.push('(the index was already empty)')
          lines.push(describeHead(after))
          return truncate(lines.join('\n'), args.maxChars)
        }

        const stageArgv = stageAll ? ['add', '-A'] : update ? ['add', '-u'] : ['add', '--', ...paths]
        const result = await runGit(repo, stageArgv, { timeout: TIMEOUT_LOCAL })
        if (result.code !== 0) {
          const detail = (result.stderr || result.stdout).trim()
          if (/did not match any files/i.test(detail)) {
            throw new GitError(
              `git_stage: none of the given paths match files in the repository: ${paths.join(', ')}. `
              + 'Pathspecs are relative to the repository root; check them with git_status.',
              { detail },
            )
          }
          throw new GitError(`git_stage: stage failed: ${detail || `exit code ${result.code}`}`, { detail })
        }

        const after = await readStatus(repo)
        const beforeStaged = stagedPathSet(before)
        const newlyStaged = [...stagedPathSet(after)].filter((entry) => !beforeStaged.has(entry))
        const lines = [`staged: ${newlyStaged.length} path(s)`]
        for (const entry of newlyStaged.slice(0, 200)) lines.push(`+ ${entry}`)
        if (newlyStaged.length === 0) lines.push('(no new paths; the index already matches the working tree)')
        lines.push(describeHead(after))
        return truncate(lines.join('\n'), args.maxChars)
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `git stage${args.unstage === true ? ' (unstage)' : args.all === true ? ' -A' : ''}`,
        kind: 'other',
      }),
    }),

    // -----------------------------------------------------------------------
    // git_commit
    // -----------------------------------------------------------------------
    defineGitTool({
      name: 'git_commit',
      description:
        'Create a commit from the staged changes (optionally staging `paths` first). '
        + 'Fails when nothing is staged unless allowEmpty: true; amending the previous commit requires confirm: true.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: REPO_PATH_PROPERTY,
          message: { type: 'string', description: 'Commit message (subject line plus optional body).' },
          paths: {
            type: 'array',
            items: { type: 'string' },
            description: 'Pathspecs staged before committing (equivalent to git_stage first).',
          },
          amend: { type: 'boolean', description: 'Rewrite the previous commit instead of creating a new one (requires confirm: true).' },
          allowEmpty: { type: 'boolean', description: 'Allow a commit with no changes (git commit --allow-empty).' },
          noVerify: { type: 'boolean', description: 'Skip pre-commit and commit-msg hooks (git commit --no-verify).' },
          confirm: CONFIRM_PROPERTY,
        },
        required: ['message'],
      },
      async execute(args) {
        const repo = await resolveRepo(baseDirectory(args))
        const message = typeof args.message === 'string' ? args.message.trim() : ''
        if (message === '') {
          throw new GitError('git_commit: message is required and must not be empty. Pass message: "<commit subject>".')
        }
        const amend = args.amend === true
        if (amend) {
          requireConfirm(args.confirm, 'git_commit --amend (rewrites the previous commit)')
        }
        const paths = toPathList(args.paths)
        const allowEmpty = args.allowEmpty === true
        const noVerify = args.noVerify === true

        if (paths.length > 0) {
          const addResult = await runGit(repo, ['add', '--', ...paths], { timeout: TIMEOUT_LOCAL })
          if (addResult.code !== 0) {
            const detail = (addResult.stderr || addResult.stdout).trim()
            throw new GitError(
              `git_commit: could not stage ${paths.join(', ')}: ${detail || `exit code ${addResult.code}`}. `
              + 'Check the pathspecs with git_status, then retry.',
              { detail },
            )
          }
        }

        if (!amend && !allowEmpty) {
          const status = await readStatus(repo)
          if (stagedPathSet(status).size === 0) {
            throw new GitError('git_commit: no staged changes. Stage files with git_stage first, or pass allowEmpty: true.')
          }
        }

        const argv = ['commit', '-m', message]
        if (amend) argv.push('--amend')
        if (allowEmpty) argv.push('--allow-empty')
        if (noVerify) argv.push('--no-verify')
        const result = await runGit(repo, argv, { timeout: TIMEOUT_LOCAL })
        if (result.code !== 0) {
          const detail = (result.stderr || result.stdout).trim()
          const hint = /pre-commit|hook|husky/i.test(detail)
            ? ' A hook rejected the commit: fix the reported problem, or pass noVerify: true to skip hooks.'
            : ''
          throw new GitError(`git_commit: commit failed: ${detail || `exit code ${result.code}`}.${hint}`, { detail })
        }

        const summary = await commitSummary(repo)
        const status = await readStatus(repo)
        const lines = [`${amend ? 'amended' : 'committed'} ${summary ?? '(new commit; summary unavailable)'}`]
        lines.push(describeBranch(status))
        lines.push(describeChanges(status))
        return truncate(lines.join('\n'), args.maxChars)
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `git commit${args.amend === true ? ' --amend' : ''}`,
        kind: 'other',
      }),
    }),

    // -----------------------------------------------------------------------
    // git_checkout
    // -----------------------------------------------------------------------
    defineGitTool({
      name: 'git_checkout',
      description:
        'Switch branches or commits, create a branch and switch to it (create), or restore working-tree files (paths). '
        + 'Discarding local changes with force: true requires confirm: true.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: REPO_PATH_PROPERTY,
          ref: { type: 'string', description: 'Branch, tag, or commit to check out.' },
          create: { type: 'string', description: 'Name of a new branch to create and switch to (git checkout -b).' },
          paths: {
            type: 'array',
            items: { type: 'string' },
            description: 'Pathspecs to restore from the index/HEAD (discards their local edits).',
          },
          force: { type: 'boolean', description: 'Force the checkout, discarding conflicting local changes (requires confirm: true).' },
          detach: { type: 'boolean', description: 'Detach HEAD instead of attaching to a branch (git checkout --detach).' },
          confirm: CONFIRM_PROPERTY,
        },
        required: [],
      },
      async execute(args) {
        const repo = await resolveRepo(baseDirectory(args))
        const create = optionalString(args.create)
        const ref = optionalString(args.ref)
        const paths = toPathList(args.paths)
        const force = args.force === true
        const detach = args.detach === true
        if (create === null && ref === null && paths.length === 0) {
          throw new GitError('git_checkout: nothing to check out. Pass ref to switch, create to create and switch a branch, or paths to restore files.')
        }
        if (force) {
          requireConfirm(args.confirm, `git_checkout --force${ref === null ? '' : ` (${ref})`} (discards local changes)`)
        }

        if (create !== null) {
          const result = await runGit(repo, ['checkout', '-b', create, ...(ref === null ? [] : [ref])], { timeout: TIMEOUT_LOCAL })
          if (result.code !== 0) {
            const detail = (result.stderr || result.stdout).trim()
            if (/already exists/i.test(detail)) {
              throw new GitError(
                `git_checkout: branch "${create}" already exists. Switch to it with ref: "${create}", `
                + `or create a differently named branch.`,
                { detail },
              )
            }
            throw new GitError(`git_checkout: could not create branch "${create}": ${detail || `exit code ${result.code}`}`, { detail })
          }
          const status = await readStatus(repo)
          const summary = await commitSummary(repo)
          const lines = [`checked out ${create} (created${ref === null ? '' : ` from ${ref}`})`]
          if (summary !== null) lines.push(`HEAD: ${summary}`)
          lines.push(describeBranch(status))
          return truncate(lines.join('\n'), args.maxChars)
        }

        if (paths.length > 0) {
          const before = await readStatus(repo)
          const dirtyBefore = dirtyPathSet(before)
          const result = await runGit(repo, ['checkout', '--', ...paths], { timeout: TIMEOUT_LOCAL })
          if (result.code !== 0) {
            const detail = (result.stderr || result.stdout).trim()
            throw new GitError(
              `git_checkout: could not restore ${paths.join(', ')}: ${detail || `exit code ${result.code}`}. `
              + 'Check that the paths are tracked at the current revision.',
              { detail },
            )
          }
          const after = await readStatus(repo)
          const dirtyAfter = dirtyPathSet(after)
          const restored = paths.filter((entry) => dirtyBefore.has(entry) && !dirtyAfter.has(entry))
          const lines = [`restored ${restored.length} file(s)`]
          for (const entry of restored.slice(0, 200)) lines.push(`~ ${entry}`)
          if (restored.length === 0) lines.push('(the given paths already matched HEAD)')
          lines.push(describeHead(after))
          return truncate(lines.join('\n'), args.maxChars)
        }

        const argv = force
          ? ['checkout', '--force', ref]
          : ['checkout', ...(detach ? ['--detach'] : []), ref]
        const result = await runGit(repo, argv, { timeout: TIMEOUT_LOCAL })
        if (result.code !== 0) {
          const detail = (result.stderr || result.stdout).trim()
          const hint = /local changes .* would be overwritten|Please commit your changes or stash them/i.test(detail)
            ? ' Commit or stash the local changes first, or pass force: true with confirm: true to discard them.'
            : ''
          throw new GitError(`git_checkout: could not check out "${ref}": ${detail || `exit code ${result.code}`}.${hint}`, { detail })
        }
        const status = await readStatus(repo)
        const summary = await commitSummary(repo)
        const lines = [`checked out ${ref}`]
        if (summary !== null) lines.push(`HEAD: ${summary}`)
        lines.push(describeBranch(status))
        lines.push(describeChanges(status))
        return truncate(lines.join('\n'), args.maxChars)
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `git checkout ${args.create ?? args.ref ?? (Array.isArray(args.paths) ? `${args.paths.length} path(s)` : '')}`.trim(),
        kind: 'other',
      }),
    }),

    // -----------------------------------------------------------------------
    // git_branch
    // -----------------------------------------------------------------------
    defineGitTool({
      name: 'git_branch',
      description:
        'List, create, delete, rename branches, or set a branch upstream. '
        + 'Force-deleting an unmerged branch (force: true) requires confirm: true.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: REPO_PATH_PROPERTY,
          action: { type: 'string', enum: ['list', 'create', 'delete', 'rename', 'set-upstream'], description: 'Operation to perform.' },
          name: { type: 'string', description: 'Branch name (create/delete/rename/set-upstream).' },
          newName: { type: 'string', description: 'New branch name for action: "rename".' },
          ref: { type: 'string', description: 'Start point for create, or the upstream ref for set-upstream (e.g. origin/main).' },
          force: { type: 'boolean', description: 'Delete an unmerged branch with git branch -D (requires confirm: true).' },
          includeRemote: { type: 'boolean', description: 'Include remote-tracking branches in the list (git branch -a).' },
          confirm: CONFIRM_PROPERTY,
        },
        required: ['action'],
      },
      async execute(args) {
        const repo = await resolveRepo(baseDirectory(args))
        const action = requiredString(args.action, 'git_branch', 'action', 'Use one of: list, create, delete, rename, set-upstream.')
        if (!['list', 'create', 'delete', 'rename', 'set-upstream'].includes(action)) {
          throw new GitError(`git_branch: unknown action "${action}". Use one of: list, create, delete, rename, set-upstream.`)
        }

        if (action === 'list') {
          const argv = ['branch', '-vv']
          if (args.includeRemote === true) argv.push('-a')
          const output = await gitOrThrow(repo, argv, { action: 'git_branch (list)' })
          const lines = textLines(output, 5000)
          const result = [`branches: ${lines.length}`]
          for (const line of lines) result.push(line)
          if (lines.length === 0) result.push('(no branches yet; the repository has no commits)')
          return truncate(result.join('\n'), args.maxChars)
        }

        const status = await readStatus(repo)
        const name = optionalString(args.name)

        if (action === 'create') {
          if (name === null) throw new GitError('git_branch: name is required for action: "create".')
          const exists = await runGit(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${name}`], { timeout: TIMEOUT_LOCAL })
          if (exists.code === 0) {
            throw new GitError(
              `git_branch: branch "${name}" already exists. Switch to it with git_checkout ref: "${name}", `
              + 'or pass create to git_checkout to create a new branch.',
            )
          }
          const argv = ['branch', name, ...(optionalString(args.ref) === null ? [] : [requiredString(args.ref, 'git_branch', 'ref')])]
          const result = await runGit(repo, argv, { timeout: TIMEOUT_LOCAL })
          if (result.code !== 0) {
            const detail = (result.stderr || result.stdout).trim()
            throw new GitError(`git_branch: could not create branch "${name}": ${detail || `exit code ${result.code}`}`, { detail })
          }
          const after = await readStatus(repo)
          return truncate(
            `created branch ${name}${optionalString(args.ref) === null ? '' : ` from ${optionalString(args.ref)}`}\n${describeHead(after)}`,
            args.maxChars,
          )
        }

        if (action === 'delete') {
          if (name === null) throw new GitError('git_branch: name is required for action: "delete".')
          const force = args.force === true
          if (force) {
            requireConfirm(args.confirm, `git_branch -D (delete branch "${name}" even if not merged)`)
          }
          const result = await runGit(repo, ['branch', force ? '-D' : '-d', name], { timeout: TIMEOUT_LOCAL })
          if (result.code !== 0) {
            const detail = (result.stderr || result.stdout).trim()
            if (/not fully merged/i.test(detail)) {
              throw new GitError(
                `git_branch: branch "${name}" is not fully merged. Merge it first, or pass force: true together with confirm: true to delete it anyway.`,
                { detail },
              )
            }
            throw new GitError(`git_branch: could not delete branch "${name}": ${detail || `exit code ${result.code}`}`, { detail })
          }
          const after = await readStatus(repo)
          return truncate(`deleted branch ${name} (${force ? '-D' : '-d'})\n${describeHead(after)}`, args.maxChars)
        }

        if (action === 'rename') {
          if (name === null) throw new GitError('git_branch: name is required for action: "rename".')
          const newName = optionalString(args.newName)
          if (newName === null) throw new GitError('git_branch: newName is required for action: "rename".')
          const result = await runGit(repo, ['branch', '-m', name, newName], { timeout: TIMEOUT_LOCAL })
          if (result.code !== 0) {
            const detail = (result.stderr || result.stdout).trim()
            throw new GitError(`git_branch: could not rename "${name}" to "${newName}": ${detail || `exit code ${result.code}`}`, { detail })
          }
          const after = await readStatus(repo)
          return truncate(`renamed branch ${name} → ${newName}\n${describeHead(after)}`, args.maxChars)
        }

        // action === 'set-upstream'
        const upstream = requiredString(args.ref, 'git_branch', 'ref', 'Pass the upstream ref for set-upstream, e.g. ref: "origin/main".')
        const argv = ['branch', `--set-upstream-to=${upstream}`]
        if (name !== null) argv.push(name)
        const result = await runGit(repo, argv, { timeout: TIMEOUT_LOCAL })
        if (result.code !== 0) {
          const detail = (result.stderr || result.stdout).trim()
          throw new GitError(
            `git_branch: could not set upstream "${upstream}"${name === null ? '' : ` for "${name}"`}: ${detail || `exit code ${result.code}`}. `
            + 'The upstream ref must exist (fetch first with git_sync action: "fetch").',
            { detail },
          )
        }
        const after = await readStatus(repo)
        return truncate(
          `upstream of ${name ?? (status.branch?.head ?? 'current branch')} set to ${upstream}\n${describeBranch(after)}`,
          args.maxChars,
        )
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `git branch ${args.action ?? ''}`.trim(),
        kind: 'other',
      }),
    }),

    // -----------------------------------------------------------------------
    // git_tag
    // -----------------------------------------------------------------------
    defineGitTool({
      name: 'git_tag',
      description:
        'List, create (lightweight or annotated), or delete git tags. '
        + 'Deleting a tag requires confirm: true; moving an existing tag with force also requires confirm: true.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: REPO_PATH_PROPERTY,
          action: { type: 'string', enum: ['list', 'create', 'delete'], description: 'Operation to perform.' },
          name: { type: 'string', description: 'Tag name (create/delete).' },
          message: { type: 'string', description: 'Annotated-tag message; omit for a lightweight tag.' },
          ref: { type: 'string', description: 'Commit/branch to tag (defaults to HEAD).' },
          force: { type: 'boolean', description: 'Move an existing tag with git tag -f (requires confirm: true).' },
          pattern: { type: 'string', description: 'Glob filter for action: "list" (e.g. "v1.*").' },
          confirm: CONFIRM_PROPERTY,
        },
        required: ['action'],
      },
      async execute(args) {
        const repo = await resolveRepo(baseDirectory(args))
        const action = requiredString(args.action, 'git_tag', 'action', 'Use one of: list, create, delete.')
        if (!['list', 'create', 'delete'].includes(action)) {
          throw new GitError(`git_tag: unknown action "${action}". Use one of: list, create, delete.`)
        }

        if (action === 'list') {
          const pattern = optionalString(args.pattern)
          const argv = [
            'tag',
            '-l',
            ...(pattern === null ? [] : [pattern]),
            '--sort=-creatordate',
            '--format=%(refname:short)\t%(creatordate:short)\t%(subject)',
          ]
          const result = await runGit(repo, argv, { timeout: TIMEOUT_LOCAL })
          if (result.code !== 0) {
            const detail = (result.stderr || result.stdout).trim()
            throw new GitError(`git_tag: list failed: ${detail || `exit code ${result.code}`}`, { detail })
          }
          const rows = textLines(result.stdout, 5000)
          const lines = [`tags: ${rows.length}`]
          for (const row of rows) {
            const cells = row.split('\t')
            const tagName = (cells[0] ?? '').trim()
            const created = (cells[1] ?? '').trim()
            const subject = (cells[2] ?? '').trim()
            lines.push(`  ${tagName}${created === '' ? '' : `  ${created}`}${subject === '' ? '' : `  ${subject}`}`)
          }
          if (rows.length === 0) lines.push('(no tags)')
          return truncate(lines.join('\n'), args.maxChars)
        }

        const name = optionalString(args.name)
        if (name === null) throw new GitError(`git_tag: name is required for action: "${action}".`)

        if (action === 'create') {
  const message = optionalString(args.message, { allowLeadingDash: true })
          const ref = optionalString(args.ref)
          const force = args.force === true
          if (force) requireConfirm(args.confirm, `git_tag -f (move existing tag "${name}")`)
          const argv = ['tag']
          if (force) argv.push('-f')
          if (message !== null) argv.push('-a', name, '-m', message)
          else argv.push(name)
          if (ref !== null) argv.push(ref)
          const result = await runGit(repo, argv, { timeout: TIMEOUT_LOCAL })
          if (result.code !== 0) {
            const detail = (result.stderr || result.stdout).trim()
            if (/already exists/i.test(detail)) {
              throw new GitError(
                `git_tag: tag "${name}" already exists. Pass force: true together with confirm: true to move it.`,
                { detail },
              )
            }
            throw new GitError(`git_tag: could not create tag "${name}": ${detail || `exit code ${result.code}`}`, { detail })
          }
          const sha = await shortSha(repo, name)
          const count = await gitOrThrow(repo, ['tag', '-l'], { action: 'git_tag (list)' })
          const total = count.split(/\r?\n/).filter((line) => line.trim() !== '').length
          return truncate(
            `created ${message === null ? 'lightweight' : 'annotated'} tag ${name}${sha === null ? '' : ` → ${sha}`}`
            + `${ref === null ? '' : ` (at ${ref})`}\ntags: ${total}`,
            args.maxChars,
          )
        }

        // action === 'delete'
        requireConfirm(args.confirm, `git_tag -d (delete tag "${name}")`)
        const result = await runGit(repo, ['tag', '-d', name], { timeout: TIMEOUT_LOCAL })
        if (result.code !== 0) {
          const detail = (result.stderr || result.stdout).trim()
          if (/not found/i.test(detail)) {
            throw new GitError(`git_tag: tag "${name}" does not exist. Check names with git_tag action: "list".`, { detail })
          }
          throw new GitError(`git_tag: could not delete tag "${name}": ${detail || `exit code ${result.code}`}`, { detail })
        }
        const count = await gitOrThrow(repo, ['tag', '-l'], { action: 'git_tag (list)' })
        const total = count.split(/\r?\n/).filter((line) => line.trim() !== '').length
        return truncate(`deleted tag ${name}\ntags: ${total}`, args.maxChars)
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `git tag ${args.action ?? ''}`.trim(),
        kind: 'other',
      }),
    }),

    // -----------------------------------------------------------------------
    // git_stash
    // -----------------------------------------------------------------------
    defineGitTool({
      name: 'git_stash',
      description:
        'Save, inspect, restore, or drop stash entries (git stash list/push/pop/apply/drop/show). '
        + 'Dropping a stash entry requires confirm: true.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: REPO_PATH_PROPERTY,
          action: { type: 'string', enum: ['list', 'push', 'pop', 'apply', 'drop', 'show'], description: 'Operation to perform.' },
          message: { type: 'string', description: 'Message stored with the stash (push only).' },
          index: { type: 'number', description: 'Stash entry index, e.g. 0 for stash@{0}. Default 0.' },
          paths: { type: 'array', items: { type: 'string' }, description: 'Pathspecs to stash (push only).' },
          includeUntracked: { type: 'boolean', description: 'Also stash untracked files (git stash push -u).' },
          confirm: { type: 'boolean', description: 'Required for action: "drop".' },
        },
        required: ['action'],
      },
      async execute(args) {
        const repo = await resolveRepo(baseDirectory(args))
        const action = requiredString(args.action, 'git_stash', 'action', 'Use one of: list, push, pop, apply, drop, show.')
        if (!['list', 'push', 'pop', 'apply', 'drop', 'show'].includes(action)) {
          throw new GitError(`git_stash: unknown action "${action}". Use one of: list, push, pop, apply, drop, show.`)
        }
        const index = clampNumber(args.index, { min: 0, max: 1000, fallback: 0 })
        const selector = `stash@{${index}}`

        if (action === 'list') {
          const output = await gitOrThrow(repo, ['stash', 'list', '--date=short'], { action: 'git_stash (list)' })
          const rows = textLines(output, 5000)
          const lines = [`stashes: ${rows.length}`]
          for (const row of rows) lines.push(`  ${row}`)
          if (rows.length === 0) lines.push('(no stashes)')
          return truncate(lines.join('\n'), args.maxChars)
        }

        if (action === 'push') {
  const message = optionalString(args.message, { allowLeadingDash: true })
          const paths = toPathList(args.paths)
          const argv = ['stash', 'push']
          if (args.includeUntracked === true) argv.push('-u')
          if (message !== null) argv.push('-m', message)
          if (paths.length > 0) argv.push('--', ...paths)
          const result = await runGit(repo, argv, { timeout: TIMEOUT_LOCAL })
          if (result.code !== 0) {
            const detail = (result.stderr || result.stdout).trim()
            throw new GitError(`git_stash: push failed: ${detail || `exit code ${result.code}`}`, { detail })
          }
          const created = textLines(result.stdout, 3)
          const listOutput = await gitOrThrow(repo, ['stash', 'list'], { action: 'git_stash (list)' })
          const total = listOutput.split(/\r?\n/).filter((line) => line.trim() !== '').length
          const status = await readStatus(repo)
          const lines = [`stash push: ${created.length > 0 ? created[0] : 'working tree clean, nothing was stashed'}`]
          lines.push(`stashes: ${total}`)
          lines.push(describeHead(status))
          return truncate(lines.join('\n'), args.maxChars)
        }

        if (action === 'show') {
          const result = await runGit(repo, ['stash', 'show', '-p', '--no-color', selector], { timeout: TIMEOUT_LOCAL })
          if (result.code !== 0) {
            const detail = (result.stderr || result.stdout).trim()
            throw new GitError(
              `git_stash: cannot show ${selector}: ${detail || `exit code ${result.code}`}. `
              + 'List available entries with git_stash action: "list".',
              { detail },
            )
          }
          const body = result.stdout.replace(/\r?\n$/, '')
          return truncate(`stash show ${selector}\n${body === '' ? '(no changes in this stash)' : body}`, args.maxChars)
        }

        if (action === 'drop') {
          requireConfirm(args.confirm, `git_stash drop ${selector} (deletes the stash entry)`)
          const result = await runGit(repo, ['stash', 'drop', selector], { timeout: TIMEOUT_LOCAL })
          if (result.code !== 0) {
            const detail = (result.stderr || result.stdout).trim()
            throw new GitError(`git_stash: could not drop ${selector}: ${detail || `exit code ${result.code}`}`, { detail })
          }
          const listOutput = await gitOrThrow(repo, ['stash', 'list'], { action: 'git_stash (list)' })
          const total = listOutput.split(/\r?\n/).filter((line) => line.trim() !== '').length
          const status = await readStatus(repo)
          return truncate(`dropped ${selector}\nstashes: ${total}\n${describeHead(status)}`, args.maxChars)
        }

        // action === 'pop' | 'apply'
        const result = await runGit(repo, ['stash', action, selector], { timeout: TIMEOUT_LOCAL })
        if (result.code !== 0) {
          const detail = (result.stderr || result.stdout).trim()
          if (/no stash entries found|is not a valid reference/i.test(detail)) {
            throw new GitError(
              `git_stash: no stash at ${selector}. Call git_stash action: "list" to see the available entries (indices shift after each pop/drop).`,
              { detail },
            )
          }
          throw new GitError(`git_stash: ${action} ${selector} failed: ${detail || `exit code ${result.code}`}`, { detail })
        }
        const listOutput = await gitOrThrow(repo, ['stash', 'list'], { action: 'git_stash (list)' })
        const total = listOutput.split(/\r?\n/).filter((line) => line.trim() !== '').length
        const status = await readStatus(repo)
        const summary = textLines(`${result.stdout}\n${result.stderr}`, 6)
        const lines = [`${action} ${selector}`]
        for (const line of summary) lines.push(line)
        lines.push(`stashes: ${total}`)
        lines.push(describeHead(status))
        return truncate(lines.join('\n'), args.maxChars)
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `git stash ${args.action ?? ''}`.trim(),
        kind: 'other',
      }),
    }),

    // -----------------------------------------------------------------------
    // git_remote
    // -----------------------------------------------------------------------
    defineGitTool({
      name: 'git_remote',
      description:
        'List configured remotes (URLs masked), or add, rename, set the URL of, or remove a remote. '
        + 'Removing a remote requires confirm: true.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: REPO_PATH_PROPERTY,
          action: { type: 'string', enum: ['list', 'add', 'remove', 'rename', 'set-url'], description: 'Operation to perform.' },
          name: { type: 'string', description: 'Remote name, e.g. origin.' },
          url: { type: 'string', description: 'Remote URL (add/set-url).' },
          newName: { type: 'string', description: 'New remote name for action: "rename".' },
          confirm: { type: 'boolean', description: 'Required for action: "remove".' },
        },
        required: ['action'],
      },
      async execute(args) {
        const repo = await resolveRepo(baseDirectory(args))
        const action = requiredString(args.action, 'git_remote', 'action', 'Use one of: list, add, remove, rename, set-url.')
        if (!['list', 'add', 'remove', 'rename', 'set-url'].includes(action)) {
          throw new GitError(`git_remote: unknown action "${action}". Use one of: list, add, remove, rename, set-url.`)
        }

        if (action === 'list') {
          const output = await gitOrThrow(repo, ['remote', '-v'], { action: 'git_remote (list)' })
          const remotes = new Map()
          for (const line of output.split(/\r?\n/)) {
            const trimmed = line.trim()
            if (trimmed === '') continue
            const match = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/.exec(trimmed)
            if (match === null) continue
            const [, name, url, kind] = match
            if (!remotes.has(name)) remotes.set(name, { fetch: null, push: null })
            remotes.get(name)[kind] = maskText(url)
          }
          const lines = [`remotes: ${remotes.size}`]
          for (const [name, entry] of remotes) {
            lines.push(`  ${name}  fetch ${entry.fetch ?? '(none)'}`)
            if (entry.push !== null && entry.push !== entry.fetch) lines.push(`  ${name}  push  ${entry.push}`)
          }
          if (remotes.size === 0) lines.push('(no remotes configured; add one with action: "add")')
          return truncate(lines.join('\n'), args.maxChars)
        }

        const name = optionalString(args.name)
        if (name === null) throw new GitError(`git_remote: name is required for action: "${action}".`)

        if (action === 'add') {
          const url = requiredString(args.url, 'git_remote', 'url', 'Pass the remote URL, e.g. url: "https://host/team/repo.git".')
          const existing = await remoteUrl(repo, name)
          if (existing !== null) {
            throw new GitError(`git_remote: remote "${name}" already exists (${maskText(existing)}). Use action: "set-url" to change it, or remove it first.`)
          }
          const result = await runGit(repo, ['remote', 'add', name, url], { timeout: TIMEOUT_LOCAL })
          if (result.code !== 0) {
            const detail = (result.stderr || result.stdout).trim()
            throw new GitError(`git_remote: could not add "${name}": ${detail || `exit code ${result.code}`}`, { detail })
          }
          return truncate(`added remote ${name} → ${maskText(url)}`, args.maxChars)
        }

        if (action === 'remove') {
          requireConfirm(args.confirm, `git_remote remove (deletes remote "${name}" and its remote-tracking refs)`)
          const result = await runGit(repo, ['remote', 'remove', name], { timeout: TIMEOUT_LOCAL })
          if (result.code !== 0) {
            const detail = (result.stderr || result.stdout).trim()
            throw new GitError(
              `git_remote: could not remove "${name}": ${detail || `exit code ${result.code}`}. Check the name with action: "list".`,
              { detail },
            )
          }
          const remaining = await gitOrThrow(repo, ['remote'], { action: 'git_remote (list)' })
          const names = remaining.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '')
          return truncate(`removed remote ${name}\nremotes: ${names.length}${names.length === 0 ? '' : ` (${names.join(', ')})`}`, args.maxChars)
        }

        if (action === 'rename') {
          const newName = optionalString(args.newName)
          if (newName === null) throw new GitError('git_remote: newName is required for action: "rename".')
          const result = await runGit(repo, ['remote', 'rename', name, newName], { timeout: TIMEOUT_LOCAL })
          if (result.code !== 0) {
            const detail = (result.stderr || result.stdout).trim()
            throw new GitError(`git_remote: could not rename "${name}" to "${newName}": ${detail || `exit code ${result.code}`}`, { detail })
          }
          return truncate(`renamed remote ${name} → ${newName}`, args.maxChars)
        }

        // action === 'set-url'
        const url = requiredString(args.url, 'git_remote', 'url', 'Pass the new remote URL.')
        const result = await runGit(repo, ['remote', 'set-url', name, url], { timeout: TIMEOUT_LOCAL })
        if (result.code !== 0) {
          const detail = (result.stderr || result.stdout).trim()
          throw new GitError(`git_remote: could not set the URL of "${name}": ${detail || `exit code ${result.code}`}`, { detail })
        }
        return truncate(`set url of remote ${name} → ${maskText(url)}`, args.maxChars)
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `git remote ${args.action ?? ''}`.trim(),
        kind: 'other',
      }),
    }),

    // -----------------------------------------------------------------------
    // git_merge
    // -----------------------------------------------------------------------
    defineGitTool({
      name: 'git_merge',
      description:
        'Merge a ref into the current branch (start), or finish/undo a merge that stopped on conflicts '
        + '(continue runs git commit --no-edit, abort runs git merge --abort). '
        + 'Conflicts are reported, not thrown: resolve them, git_stage the result, then continue.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: REPO_PATH_PROPERTY,
          action: { type: 'string', enum: ['start', 'abort', 'continue'], description: 'Merge step to perform.' },
          ref: { type: 'string', description: 'Branch/tag/commit to merge in (required for action: "start").' },
          noFf: { type: 'boolean', description: 'Always create a merge commit (git merge --no-ff).' },
          message: { type: 'string', description: 'Merge commit message (start only; git merge -m).' },
        },
        required: ['action'],
      },
      async execute(args) {
        const repo = await resolveRepo(baseDirectory(args))
        const action = requiredString(args.action, 'git_merge', 'action', 'Use one of: start, abort, continue.')
        if (!['start', 'abort', 'continue'].includes(action)) {
          throw new GitError(`git_merge: unknown action "${action}". Use one of: start, abort, continue.`)
        }

        if (action === 'start') {
          const ref = requiredString(args.ref, 'git_merge', 'ref', 'Pass the branch/tag/commit to merge, e.g. ref: "feature/login".')
  const message = optionalString(args.message, { allowLeadingDash: true })
          const argv = ['merge']
          if (args.noFf === true) argv.push('--no-ff')
          if (message !== null) argv.push('-m', message)
          argv.push(ref)
          const result = await runGit(repo, argv, { timeout: TIMEOUT_LOCAL })
          const conflicts = await conflictPaths(repo)
          if (result.code !== 0) {
            if (conflicts.length > 0) {
              const status = await readStatus(repo)
              const lines = [`merge ${ref}: conflicts in ${conflicts.length} file(s)`]
              for (const entry of conflicts.slice(0, 200)) lines.push(`  - ${entry}`)
              if (conflicts.length > 200) lines.push(`  … ${conflicts.length - 200} more`)
              lines.push('')
              lines.push('next steps:')
              lines.push('  1. resolve the conflicts in the listed files')
              lines.push('  2. stage the resolved files with git_stage paths: [...]')
              lines.push('  3. call git_merge with action: "continue" (runs git commit --no-edit)')
              lines.push('  or call git_merge with action: "abort" to discard the merge and restore the pre-merge state')
              lines.push('')
              lines.push(describeBranch(status))
              lines.push(describeChanges(status))
              return truncate(lines.join('\n'), args.maxChars)
            }
            const detail = (result.stderr || result.stdout).trim()
            if (/not something we can merge|unknown revision|did not match any/i.test(detail)) {
              throw new GitError(
                `git_merge: "${ref}" is not a valid ref. Check branch names with git_branch action: "list" `
                + 'and tags with git_tag action: "list".',
                { detail },
              )
            }
            if (/local changes .* would be overwritten|Please commit your changes or stash them/i.test(detail)) {
              throw new GitError(
                'git_merge: the working tree has changes the merge would overwrite. '
                + 'Commit them with git_commit, or stash them with git_stash action: "push", then retry.',
                { detail },
              )
            }
            throw new GitError(`git_merge: git merge ${ref} failed: ${detail || `exit code ${result.code}`}`, { detail })
          }
          const status = await readStatus(repo)
          const summary = await commitSummary(repo)
          const detailLines = textLines(result.stdout, 4)
          const lines = [`merge ${ref}: clean`]
          for (const line of detailLines) lines.push(line)
          if (summary !== null) lines.push(`HEAD: ${summary}`)
          lines.push(describeBranch(status))
          lines.push(describeChanges(status))
          return truncate(lines.join('\n'), args.maxChars)
        }

        const merging = await isMergeInProgress(repo)
        if (!merging) {
          throw new GitError(
            `git_merge: no merge in progress, so there is nothing to ${action}. `
            + 'Start one with action: "start" and ref: "<branch>" first.',
          )
        }

        if (action === 'abort') {
          await gitOrThrow(repo, ['merge', '--abort'], { action: 'git_merge --abort' })
          const status = await readStatus(repo)
          const summary = await commitSummary(repo)
          const lines = ['merge aborted (working tree restored to the pre-merge state)']
          if (summary !== null) lines.push(`HEAD: ${summary}`)
          lines.push(describeBranch(status))
          lines.push(describeChanges(status))
          return truncate(lines.join('\n'), args.maxChars)
        }

        // action === 'continue'
        const conflicts = await conflictPaths(repo)
        if (conflicts.length > 0) {
          const lines = [`git_merge: ${conflicts.length} conflict(s) still unresolved, cannot continue:`]
          for (const entry of conflicts.slice(0, 200)) lines.push(`  - ${entry}`)
          lines.push('')
          lines.push('Resolve them, stage the resolved files with git_stage paths: [...], then retry action: "continue".')
          throw new GitError(lines.join('\n'))
        }
        const result = await runGit(repo, ['commit', '--no-edit'], { timeout: TIMEOUT_LOCAL })
        if (result.code !== 0) {
          const detail = (result.stderr || result.stdout).trim()
          if (/nothing to commit|no changes added/i.test(detail)) {
            throw new GitError(
              'git_merge: nothing is staged for the merge commit. Stage the resolved files with git_stage, then retry action: "continue".',
              { detail },
            )
          }
          throw new GitError(`git_merge: could not finish the merge (git commit --no-edit failed): ${detail || `exit code ${result.code}`}`, { detail })
        }
        const status = await readStatus(repo)
        const summary = await commitSummary(repo)
        const lines = [`merge continued: ${summary ?? 'merge commit created'}`]
        lines.push(describeBranch(status))
        lines.push(describeChanges(status))
        return truncate(lines.join('\n'), args.maxChars)
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `git merge ${args.action ?? ''} ${args.ref ?? ''}`.trim(),
        kind: 'other',
      }),
    }),

    // -----------------------------------------------------------------------
    // git_reset
    // -----------------------------------------------------------------------
    defineGitTool({
      name: 'git_reset',
      description:
        'Move HEAD and reset the index/working tree (git reset --soft/--mixed/--hard). '
        + 'mode: "hard" discards working-tree changes and requires confirm: true.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: REPO_PATH_PROPERTY,
          mode: { type: 'string', enum: ['soft', 'mixed', 'hard'], description: 'Reset mode (git reset --soft|--mixed|--hard).' },
          ref: { type: 'string', description: 'Target revision. Default HEAD.' },
          confirm: { type: 'boolean', description: 'Required for mode: "hard".' },
        },
        required: ['mode'],
      },
      async execute(args) {
        const repo = await resolveRepo(baseDirectory(args))
        const mode = requiredString(args.mode, 'git_reset', 'mode', 'Use one of: soft, mixed, hard.')
        if (!['soft', 'mixed', 'hard'].includes(mode)) {
          throw new GitError(`git_reset: unknown mode "${mode}". Use one of: soft, mixed, hard.`)
        }
        if (mode === 'hard') {
          requireConfirm(args.confirm, 'git_reset --hard (discards all uncommitted working-tree changes)')
        }
        const ref = optionalString(args.ref) ?? 'HEAD'
        const result = await runGit(repo, ['reset', `--${mode}`, ref], { timeout: TIMEOUT_LOCAL })
        if (result.code !== 0) {
          const detail = (result.stderr || result.stdout).trim()
          throw new GitError(`git_reset: git reset --${mode} ${ref} failed: ${detail || `exit code ${result.code}`}`, { detail })
        }
        const status = await readStatus(repo)
        const summary = await commitSummary(repo)
        const lines = [`reset(${mode}) → ${summary ?? 'no HEAD (repository has no commits)'}`]
        lines.push(describeHead(status))
        lines.push(describeBranch(status))
        return truncate(lines.join('\n'), args.maxChars)
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `git reset --${args.mode ?? ''}`.trim(),
        kind: 'other',
      }),
    }),

    // -----------------------------------------------------------------------
    // git_sync
    // -----------------------------------------------------------------------
    defineGitTool({
      name: 'git_sync',
      description:
        'Talk to a remote: fetch, pull, or push (with optional --prune/--tags/--rebase/--set-upstream). '
        + 'A forced push uses --force-with-lease and requires confirm: true.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: REPO_PATH_PROPERTY,
          action: { type: 'string', enum: ['fetch', 'pull', 'push'], description: 'Remote operation to perform.' },
          remote: { type: 'string', description: 'Remote name. Default "origin".' },
          branch: { type: 'string', description: 'Branch to pull/push. Defaults to the current branch and its upstream.' },
          setUpstream: { type: 'boolean', description: 'Push with --set-upstream so the branch tracks the remote branch.' },
          force: { type: 'boolean', description: 'Push with --force-with-lease (requires confirm: true).' },
          prune: { type: 'boolean', description: 'Fetch with --prune to delete stale remote-tracking refs.' },
          rebase: { type: 'boolean', description: 'Pull with --rebase instead of merging.' },
          tags: { type: 'boolean', description: 'Also fetch tags (--tags).' },
          confirm: { type: 'boolean', description: 'Required for force: true.' },
        },
        required: ['action'],
      },
      async execute(args) {
        const repo = await resolveRepo(baseDirectory(args))
        const action = requiredString(args.action, 'git_sync', 'action', 'Use one of: fetch, pull, push.')
        if (!['fetch', 'pull', 'push'].includes(action)) {
          throw new GitError(`git_sync: unknown action "${action}". Use one of: fetch, pull, push.`)
        }
        const remote = optionalString(args.remote) ?? 'origin'
        const branch = optionalString(args.branch)
        const force = args.force === true
        if (force) {
          if (action !== 'push') {
            throw new GitError('git_sync: force only applies to action: "push". Remove force, or use action: "push".')
          }
          requireConfirm(args.confirm, `git_sync push --force-with-lease to ${remote} (overwrites remote history)`)
        }

        const url = await remoteUrl(repo, remote)
        if (url === null) {
          throw new GitError(
            `git_sync: remote "${remote}" is not configured in ${repo.root}. `
            + 'Add it with git_remote action: "add" name: "' + remote + '" url: "<url>", '
            + 'or pass remote: "<name>" after checking git_remote action: "list".',
          )
        }

        let argv
        if (action === 'fetch') {
          argv = ['fetch']
          if (args.prune === true) argv.push('--prune')
          if (args.tags === true) argv.push('--tags')
          argv.push(remote)
        } else if (action === 'pull') {
          argv = ['pull']
          if (args.rebase === true) argv.push('--rebase')
          if (args.tags === true) argv.push('--tags')
          argv.push(remote)
          if (branch !== null) argv.push(branch)
        } else {
          // `git push --set-upstream <remote>` refuses to guess when the branch
          // has no upstream yet, so resolve the current branch explicitly.
          let pushBranch = branch
          if (pushBranch === null && args.setUpstream === true) {
            const current = await readStatus(repo)
            if (current.branch === null || current.branch.detached === true) {
              throw new GitError('git_sync: setUpstream needs an attached branch. Pass branch: "<name>" (HEAD is currently detached).')
            }
            pushBranch = current.branch.head
          }
          argv = ['push']
          if (args.setUpstream === true) argv.push('--set-upstream')
          if (force) argv.push('--force-with-lease')
          argv.push(remote)
          if (pushBranch !== null) argv.push(pushBranch)
        }

        const result = await runGit(repo, argv, { timeout: TIMEOUT_NETWORK })
        if (result.code !== 0) {
          throw networkFailure('git_sync', `${action} with ${maskText(remote)}`, url, result, TIMEOUT_NETWORK)
        }

        const masked = textLines(maskText(`${result.stdout}\n${result.stderr}`), 6)
        const status = await readStatus(repo)
        const lines = []

        if (action === 'fetch') {
          const updatedRefs = masked.filter((line) => line.includes('->'))
          const upToDate = updatedRefs.length === 0 && !/receiving objects|resolving deltas/i.test(masked.join('\n'))
          lines.push(`sync(fetch) ${remote}: ${upToDate ? 'up to date' : `${updatedRefs.length} ref(s) updated`}`)
          for (const line of masked.slice(0, 6)) lines.push(`  ${line}`)
          lines.push(describeBranch(status))
        } else if (action === 'pull') {
          const text = masked.join('\n')
          const upToDate = /already up to date|already up-to-date/i.test(text)
          let changed = null
          if (!upToDate) changed = await countChangedFiles(repo, 'HEAD@{1}', 'HEAD')
          lines.push(`sync(pull) ${remote}${branch === null ? '' : ` ${branch}`}: ${upToDate ? 'up to date' : changed === null ? 'updated' : `${changed} file(s) changed`}`)
          for (const line of masked.slice(0, 6)) lines.push(`  ${line}`)
          lines.push(describeBranch(status))
          const summary = await commitSummary(repo)
          if (summary !== null) lines.push(`HEAD: ${summary}`)
        } else {
          const sha = await shortSha(repo)
          lines.push(`sync(push) ${remote}${branch === null ? '' : ` ${branch}`}: pushed${sha === null ? '' : ` ${sha}`}`)
          for (const line of masked.slice(0, 6)) lines.push(`  ${line}`)
          lines.push(describeBranch(status))
          if (args.setUpstream === true) lines.push('tracking: upstream configured (--set-upstream)')
        }
        return truncate(lines.join('\n'), args.maxChars)
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `git ${args.action ?? 'sync'} ${args.remote ?? ''}`.trim(),
        kind: 'other',
      }),
    }),

    // -----------------------------------------------------------------------
    // git_clone
    // -----------------------------------------------------------------------
    defineGitTool({
      name: 'git_clone',
      description:
        'Clone a repository into a new directory (optionally a single branch/depth, or with submodules). '
        + 'An existing non-empty directory needs confirm: true and is still refused by git; pass a new target instead.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          url: { type: 'string', description: 'Repository URL or local path to clone from.' },
          target: { type: 'string', description: 'Destination directory: absolute path, or relative to the workspace root.' },
          branch: { type: 'string', description: 'Only clone this branch (git clone --branch).' },
          depth: { type: 'number', description: 'Shallow clone depth; omit or 0 for a full clone.' },
          recursive: { type: 'boolean', description: 'Also clone submodules (git clone --recurse-submodules).' },
          confirm: { type: 'boolean', description: 'Required when the target directory already exists and is not empty.' },
        },
        required: ['url', 'target'],
      },
      async execute(args) {
        const url = requiredString(args.url, 'git_clone', 'url', 'Pass the repository URL or a local path.')
        const targetRaw = requiredString(args.target, 'git_clone', 'target', 'Pass an absolute path, or a path relative to the workspace root.')
        const target = normalizeInputPath(targetRaw, baseDirectory({}))
        const branch = optionalString(args.branch)
        const depth = optionalPositiveInteger(args.depth)
        const recursive = args.recursive === true

        if (existsSync(target)) {
          const stat = statSync(target)
          if (!stat.isDirectory()) {
            throw new GitError(`git_clone: target "${target}" exists and is not a directory. Pass a different target path.`)
          }
          const entries = readdirSync(target)
          if (entries.length > 0) {
            requireConfirm(
              args.confirm,
              `git_clone into the existing directory ${toPosixPath(target)} (git refuses a non-empty directory; confirm only acknowledges the attempt)`,
            )
          }
        }

        const parent = path.dirname(target)
        if (!existsSync(parent)) mkdirSync(parent, { recursive: true })

        const argv = ['clone']
        if (branch !== null) argv.push('--branch', branch)
        if (depth !== null) argv.push('--depth', String(depth))
        if (recursive) argv.push('--recurse-submodules')
        argv.push(url, target)

        const result = await runGitIn(parent, argv, { timeout: TIMEOUT_CLONE })
        if (result.code !== 0) {
          const detail = (result.stderr || result.stdout).trim()
          if (/already exists and is not an empty directory/i.test(detail)) {
            throw new GitError(
              `git_clone: ${target} already exists and is not empty; git refuses to clone into it. `
              + 'Choose a new target path, or remove the directory yourself first.',
              { detail },
            )
          }
          throw networkFailure('git_clone', `cloning ${maskText(url)} into ${target}`, url, result, TIMEOUT_CLONE)
        }

        const cloned = await resolveRepo(target)
        const status = await readStatus(cloned)
        const summary = await commitSummary(cloned)
        const lines = [`cloned ${maskText(url)} → ${toPosixPath(target)}`, describeBranch(status)]
        lines.push(summary === null ? 'HEAD: none (empty repository)' : `HEAD: ${summary}`)
        if (/\/\/[^/@\s]+@/.test(url)) {
          lines.push('note: the source URL contains credentials; they are masked here but stored in .git/config of the clone.')
        }
        return truncate(lines.join('\n'), args.maxChars)
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `git clone ${args.url ?? ''}`.trim(),
        kind: 'other',
      }),
    }),

    // -----------------------------------------------------------------------
    // git_init
    // -----------------------------------------------------------------------
    defineGitTool({
      name: 'git_init',
      description:
        'Create a new git repository in `path` (creating the directory if needed) with the given initial branch. '
        + 'Use it before git_stage/git_commit when a directory is not a repository yet.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', description: 'Directory to initialize: absolute path, or relative to the workspace root.' },
          initialBranch: { type: 'string', description: 'Initial branch name. Default "main".' },
        },
        required: ['path'],
      },
      async execute(args) {
        const raw = args.path
        if (typeof raw !== 'string' || raw.trim() === '') {
          throw new GitError('git_init: path is required. Pass an absolute path, or a path relative to the workspace root.')
        }
        const target = normalizeInputPath(raw, baseDirectory({}))
        const branch = optionalString(args.initialBranch) ?? 'main'
        if (existsSync(target)) {
          const stat = statSync(target)
          if (!stat.isDirectory()) {
            throw new GitError(`git_init: path "${target}" exists and is not a directory. Pass a directory path.`)
          }
          if (existsSync(path.join(target, '.git'))) {
            throw new GitError(
              `git_init: ${target} is already a git repository (.git exists). `
              + 'Use git_status / git_stage / git_commit there instead; git_init is only for new repositories.',
            )
          }
        } else {
          mkdirSync(target, { recursive: true })
        }

        const result = await runGitIn(target, ['init', '-b', branch], { timeout: TIMEOUT_LOCAL })
        if (result.code !== 0) {
          const detail = (result.stderr || result.stdout).trim()
          throw new GitError(`git_init: git init -b ${branch} failed in ${target}: ${detail || `exit code ${result.code}`}`, { detail })
        }
        const repo = await resolveRepo(target)
        const status = await readStatus(repo)
        const lines = [
          `initialized ${repo.root}`,
          `branch: ${status.branch?.head ?? branch}`,
          'next: add a remote with git_remote action: "add" name: "origin" url: "<url>", then stage and commit with git_stage + git_commit.',
        ]
        return truncate(lines.join('\n'), args.maxChars)
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `git init ${args.path ?? ''}`.trim(),
        kind: 'other',
      }),
    }),
  ]
}
