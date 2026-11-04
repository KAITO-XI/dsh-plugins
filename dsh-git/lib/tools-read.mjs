/**
 * Read-only git tools for the `@local/dsh-git` plugin.
 *
 * Nine tools, all safe to call at any time:
 *   git_status, git_diff, git_log, git_show, git_blame,
 *   git_grep, git_rev_parse, git_repos, git_worktrees
 *
 * Every tool resolves the repository with `resolveRepo()` from `./git.mjs` and
 * shells out through `runGit()` (fixed argv, no shell, UTF-8, timeout,
 * `core.quotepath=false`). Output is compact English text for the model and
 * always ends up in `truncate()`.
 *
 * @module @local/dsh-git/lib/tools-read
 */
import { existsSync, statSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import path from 'node:path'
import {
  DEFAULT_MAX_CHARS,
  HARD_MAX_CHARS,
  baseDirectory,
  clampNumber,
  defineGitTool,
  normalizeInputPath,
  parsePorcelainStatus,
  renderStatus,
  resolveRepo,
  runGit,
  truncate,
} from './git.mjs'

/** Canonical `path` argument description required by the contract. */
const PATH_DESCRIPTION = 'Repository path (defaults to the workspace root). Accepts a directory inside the repo.'

/** Directory names never descended into by `git_repos` (compared lowercased). */
const IGNORED_DIRECTORY_NAMES = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '__pycache__',
  '.venv',
  'venv',
  'target',
  '.idea',
  'bin',
  'obj',
])

/** Valid `git_diff` modes. */
const DIFF_MODES = ['worktree', 'staged', 'head', 'commit', 'range']

/**
 * Build one user-facing tool error (`<tool>: fact. next step`).
 * @param {string} tool Tool name.
 * @param {string} message Actionable description.
 * @returns {Error} Error carrying the prefixed message.
 */
function toolError(tool, message) {
  return new Error(`${tool}: ${message}`)
}

/**
 * Trimmed string or empty string.
 * @param {unknown} value Raw argument.
 * @returns {string} Trimmed text.
 */
function asText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Normalize a `paths` string array.
 * @param {unknown} value Raw argument.
 * @returns {string[]} Non-empty trimmed paths.
 */
function asPaths(value) {
  if (!Array.isArray(value)) return []
  return value
    .filter((item) => typeof item === 'string' && item.trim() !== '')
    .map((item) => item.trim())
}

/**
 * Convert a native path to git-style forward slashes for output.
 * @param {string} value Native path.
 * @returns {string} Path with `/` separators.
 */
function toPosix(value) {
  return value.split(path.sep).join('/')
}

/**
 * Shorten a sha and drop the boundary-commit `^` marker.
 * @param {string} value Full or abbreviated sha.
 * @param {number} [length] Characters to keep.
 * @returns {string} Abbreviated sha.
 */
function shortSha(value, length = 8) {
  return value.replace(/^\^/, '').slice(0, length)
}

/**
 * Reject refs that could be parsed as an option by git.
 * @param {string} tool Tool name for the error prefix.
 * @param {string} ref Ref about to be passed to git.
 * @param {string} [label] Human description of the argument.
 */
function assertRefSafe(tool, ref, label = 'ref') {
  if (ref.startsWith('-')) {
    throw toolError(tool, `invalid ${label} "${ref}": ${label} must not start with "-".`)
  }
}

/**
 * Effective `maxChars` for one call, using the same clamp as `truncate()`.
 * @param {unknown} value Raw argument.
 * @returns {number} Character budget.
 */
function maxCharsFor(value) {
  return clampNumber(value, { min: 1000, max: HARD_MAX_CHARS, fallback: DEFAULT_MAX_CHARS })
}

/**
 * Describe a git stderr for an error message.
 * @param {{ stdout: string, stderr: string, code: number }} result Failed git result.
 * @returns {string} Diagnostic text.
 */
function gitFailureDetail(result) {
  const detail = result.stderr.trim() !== '' ? result.stderr.trim() : result.stdout.trim()
  return detail !== '' ? detail : `exit code ${result.code}`
}

/**
 * Fail a tool call with an actionable message when git could not be run in the repo.
 * @param {string} tool Tool name.
 * @param {{ root: string }} repo Resolved repository.
 * @param {string} action What was attempted.
 * @param {{ stdout: string, stderr: string, code: number }} result Failed git result.
 * @param {string} [hint] Extra next step.
 * @returns {Error} Error to throw.
 */
function gitRunError(tool, repo, action, result, hint) {
  const suffix = hint === undefined ? '' : ` ${hint}`
  return toolError(tool, `${action} failed in ${toPosix(repo.root)}: ${gitFailureDetail(result)}.${suffix}`)
}

/**
 * Resolve the repository for a tool call, prefixing any resolution failure with
 * the tool name so the model always sees which call is wrong.
 * @param {string} tool Tool name.
 * @param {{ path?: unknown }} args Tool arguments.
 * @returns {Promise<{ root: string, gitDir: string, startDir: string }>} Resolved repository.
 */
async function resolveRepoTool(tool, args) {
  try {
    return await resolveRepo(baseDirectory(args))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw toolError(tool, message)
  }
}

/**
 * Verify that a ref resolves to an object, otherwise throw a clear error.
 * @param {{ root: string }} repo Resolved repository.
 * @param {string} ref Ref to verify.
 * @param {string} tool Tool name for the error prefix.
 */
async function assertRefResolves(repo, ref, tool) {
  const result = await runGit(repo, ['rev-parse', '--verify', '--quiet', ref])
  if (result.code === 0) return
  const headResult = await runGit(repo, ['rev-parse', '--verify', '--quiet', 'HEAD'])
  const hint = headResult.code !== 0
    ? 'This repository has no commits yet, so pass a ref that exists after the first commit, or use git_status / git_diff mode "worktree".'
    : 'Pass a commit sha, branch, tag or HEAD; git_log lists commits and git_branch lists branches.'
  throw toolError(tool, `cannot resolve ref "${ref}" in ${toPosix(repo.root)}. ${hint}`)
}

/**
 * Count the files reported by `git diff --numstat` / `git show --numstat`.
 * @param {string} text Numstat output.
 * @returns {{ files: number }} File count (binary entries included).
 */
function summarizeNumstat(text) {
  let files = 0
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    if (line.split('\t').length >= 3) files += 1
  }
  return { files }
}

/**
 * Parse one `git blame --date=short` output line into `<sha8> <date> <author> <text>`.
 * @param {string} raw Raw blame line.
 * @returns {string} Compact rendered line.
 */
function renderBlameLine(raw) {
  const match = /^\^?([0-9a-f]{7,40})\s+\((.*?)\s(\d{4}-\d{2}-\d{2})\s+\d+\)\s?(.*)$/.exec(raw)
  if (match === null) return raw.trimEnd()
  const [, sha, author, date, text] = match
  return `${sha.slice(0, 8)} ${date} ${author.trim()} ${text}`.trimEnd()
}

/**
 * Parse `git worktree list --porcelain` into structured entries.
 * @param {string} text Porcelain output.
 * @returns {Array<{ path: string, head: string, branch: string|null, detached: boolean, bare: boolean, locked: boolean }>} Worktrees in git order.
 */
function parseWorktreePorcelain(text) {
  const worktrees = []
  let current = null
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') {
      if (current !== null) {
        worktrees.push(current)
        current = null
      }
      continue
    }
    if (line.startsWith('worktree ')) {
      if (current !== null) worktrees.push(current)
      current = {
        path: line.slice('worktree '.length).trim(),
        head: '',
        branch: null,
        detached: false,
        bare: false,
        locked: false,
      }
      continue
    }
    if (current === null) continue
    if (line.startsWith('HEAD ')) current.head = line.slice('HEAD '.length).trim()
    else if (line.startsWith('branch ')) current.branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '')
    else if (line === 'detached') current.detached = true
    else if (line === 'bare') current.bare = true
    else if (line === 'locked' || line.startsWith('locked ')) current.locked = true
  }
  if (current !== null) worktrees.push(current)
  return worktrees
}

// ---------------------------------------------------------------------------
// git_status
// ---------------------------------------------------------------------------

/**
 * @returns {object} `git_status` tool definition.
 */
function createGitStatus() {
  return defineGitTool({
    name: 'git_status',
    description:
      'Show working-tree status: current branch, upstream and ahead/behind, plus staged, unstaged, untracked and conflicted files. Use it first to see what changed before git_diff or git_commit.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: PATH_DESCRIPTION },
        limit: { type: 'number', description: 'Maximum entries listed per section. Default 400.' },
      },
      required: [],
    },
    async execute(args) {
      const repo = await resolveRepoTool('git_status', args)
      if (repo.bare === true) {
        return truncate(
          `repo: ${repo.root}\nstatus: bare repository (no working tree)\n`
          + 'Use git_log, git_show, git_rev_parse, git_branch, git_tag or git_worktrees; '
          + 'staging, diffing and committing need a working tree.',
        )
      }
      const limit = clampNumber(args.limit, { min: 1, max: 5000, fallback: 400 })
      const result = await runGit(repo, ['status', '--porcelain=v1', '-b', '-z'])
      if (result.code !== 0) {
        const hint = /work tree/i.test(result.stderr)
          ? 'This repository has no working tree (bare repository); use git_log, git_show or git_rev_parse instead.'
          : 'Pass `path` as a repository root or a directory inside it.'
        throw gitRunError('git_status', repo, 'git status', result, hint)
      }
      const parsed = parsePorcelainStatus(result.stdout)
      return truncate(renderStatus(repo.root, parsed, { limit }))
    },
    presentCall: (args) => ({ card: 'generic', title: `git status ${(args ?? {}).path ?? ''}`.trim(), kind: 'read' }),
  })
}

// ---------------------------------------------------------------------------
// git_diff
// ---------------------------------------------------------------------------

/**
 * Build the argument vectors for a diff request.
 * @param {object} options Normalized diff options.
 * @returns {{ numstatArgs: string[], patchArgs: string[] }} Argument vectors.
 */
function buildDiffInvocations(options) {
  const { mode, context, paths, stat, target } = options
  const isShow = mode === 'commit'
  let base
  if (isShow) {
    // `git show` needs the commit as a positional argument; without it git shows HEAD.
    base = target === '' ? ['show'] : ['show', target]
  } else if (mode === 'range') {
    base = ['diff', target]
  } else if (mode === 'staged') {
    base = ['diff', '--cached']
  } else if (mode === 'head') {
    base = ['diff', 'HEAD']
  } else {
    base = ['diff']
  }
  const pathArgs = paths.length > 0 ? ['--', ...paths] : []
  const numstatArgs = [...base, ...(isShow ? ['--format='] : []), '--numstat', ...pathArgs]
  const patchArgs = [
    ...base,
    ...(isShow ? ['--format=fuller'] : []),
    '--no-color',
    `-U${context}`,
    ...(stat ? ['--stat'] : []),
    ...pathArgs,
  ]
  return { numstatArgs, patchArgs }
}

/**
 * @returns {object} `git_diff` tool definition.
 */
function createGitDiff() {
  return defineGitTool({
    name: 'git_diff',
    description:
      'Show changes as unified patch text. mode worktree = unstaged, staged = index, head = HEAD vs working tree, commit = one commit (needs ref), range = A..B (needs base+ref or ref like "A..B"). Set stat: true for a per-file summary.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: PATH_DESCRIPTION },
        mode: {
          type: 'string',
          enum: DIFF_MODES,
          description: 'What to compare. Default "worktree".',
        },
        ref: { type: 'string', description: 'Commit/branch/tag for mode "commit", or the upper end of "range".' },
        base: { type: 'string', description: 'Lower end of "range" (the diff is base..ref).' },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Limit the diff to these repository-relative paths.',
        },
        stat: { type: 'boolean', description: 'Also print the per-file stat summary before the patch. Default false.' },
        context: { type: 'number', description: 'Context lines around each change, 0-50. Default 3.' },
        maxChars: { type: 'number', description: 'Maximum characters returned. Default 20000.' },
      },
      required: [],
    },
    async execute(args) {
      const repo = await resolveRepoTool('git_diff', args)
      const mode = asText(args.mode) === '' ? 'worktree' : asText(args.mode)
      if (!DIFF_MODES.includes(mode)) {
        throw toolError('git_diff', `unknown mode "${mode}". Use one of: ${DIFF_MODES.join(', ')}.`)
      }
      const ref = asText(args.ref)
      const base = asText(args.base)
      if (ref !== '') assertRefSafe('git_diff', ref)
      if (base !== '') assertRefSafe('git_diff', base, 'base')
      const paths = asPaths(args.paths)
      const context = clampNumber(args.context, { min: 0, max: 50, fallback: 3 })
      const stat = args.stat === true

      let target = ''
      if (mode === 'commit' || mode === 'head') {
        if (mode === 'commit' && ref === '') {
          throw toolError('git_diff', 'mode "commit" requires ref (a commit sha, branch, tag or HEAD).')
        }
        const headCheck = await runGit(repo, ['rev-parse', '--verify', '--quiet', 'HEAD'])
        if (headCheck.code !== 0) {
          throw toolError(
            'git_diff',
            `mode "${mode}" compares against a commit, but this repository has no commits yet. `
            + 'Use mode "worktree" or "staged" (git_status shows the full picture).',
          )
        }
      }
      if (mode === 'range') {
        if (base !== '' && ref !== '') {
          target = `${base}..${ref}`
        } else if (ref.includes('..')) {
          target = ref
        } else if (base.includes('..')) {
          throw toolError('git_diff', `mode "range" needs ref when base is "${base}"; pass ref (the upper end) too.`)
        } else {
          throw toolError('git_diff', 'mode "range" requires base + ref (e.g. base: "main", ref: "feature"), or ref in the form "A..B".')
        }
      }
      if (mode === 'commit') {
        await assertRefResolves(repo, ref, 'git_diff')
        target = ref
      }

      const { numstatArgs, patchArgs } = buildDiffInvocations({ mode, context, paths, stat, target })
      const numstatResult = await runGit(repo, numstatArgs)
      const patchResult = await runGit(repo, patchArgs)
      if (patchResult.code !== 0) {
        throw gitRunError('git_diff', repo, `git diff (${mode})`, patchResult,
          'Check `ref`/`base` exist (git_rev_parse resolves them) and `paths` are repository-relative.')
      }

      const stats = numstatResult.code === 0 ? summarizeNumstat(numstatResult.stdout) : null
      const patchText = patchResult.stdout.replace(/\r?\n$/, '')
      if (stats !== null && stats.files === 0 && patchText === '') return `diff: ${mode} · no changes`
      if (stats === null) return truncate(patchText === '' ? `diff: ${mode} · no changes` : patchText, maxCharsFor(args.maxChars))

      const summary = stats.files === 0
        ? `diff: ${mode} · no changes`
        : `diff: ${mode} · ${stats.files} file(s) changed`
      if (patchText === '') return summary
      const budget = Math.max(1000, maxCharsFor(args.maxChars) - summary.length - 1)
      return `${summary}\n${truncate(patchText, budget)}`
    },
    presentCall: (args) => {
      const a = args ?? {}
      const suffix = typeof a.ref === 'string' && a.ref.trim() !== '' ? ` ${a.ref.trim()}` : ''
      return { card: 'generic', title: `git diff ${a.mode ?? 'worktree'}${suffix}`.trim(), kind: 'read' }
    },
  })
}

// ---------------------------------------------------------------------------
// git_log
// ---------------------------------------------------------------------------

/**
 * @returns {object} `git_log` tool definition.
 */
function createGitLog() {
  return defineGitTool({
    name: 'git_log',
    description:
      'List commits newest first, with hash, date, author and subject (formats: oneline/short/full). Filter by ref, author, since or paths to trace when a change entered history.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: PATH_DESCRIPTION },
        ref: { type: 'string', description: 'Revision or range to walk, e.g. "HEAD", "main", "v1.0..HEAD". Default "HEAD".' },
        count: { type: 'number', description: 'Maximum commits to list, 1-500. Default 20.' },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Only commits touching these repository-relative paths.',
        },
        author: { type: 'string', description: 'Only commits whose author matches this text (git --author).' },
        since: { type: 'string', description: 'Only commits after this date, e.g. "2 weeks ago" or "2026-01-01".' },
        format: { type: 'string', enum: ['oneline', 'short', 'full'], description: 'Line format. Default "short".' },
        maxChars: { type: 'number', description: 'Maximum characters returned. Default 20000.' },
      },
      required: [],
    },
    async execute(args) {
      const repo = await resolveRepoTool('git_log', args)
      const ref = asText(args.ref) === '' ? 'HEAD' : asText(args.ref)
      assertRefSafe('git_log', ref)
      const count = clampNumber(args.count, { min: 1, max: 500, fallback: 20 })
      const format = asText(args.format)
      const pretty = format === 'full'
        ? '%H %ad %an <%ae> %s'
        : format === 'oneline' ? '%h %s' : '%h %ad %an %s'
      const author = asText(args.author)
      const since = asText(args.since)
      const paths = asPaths(args.paths)

      const logArgs = ['log', '--no-color', '--date=short', `--pretty=format:${pretty}`, '-n', String(count)]
      if (author !== '') logArgs.push(`--author=${author}`)
      if (since !== '') logArgs.push(`--since=${since}`)
      logArgs.push(ref)
      if (paths.length > 0) logArgs.push('--', ...paths)

      const result = await runGit(repo, logArgs)
      if (result.code !== 0) {
        const headCheck = await runGit(repo, ['rev-parse', '--verify', '--quiet', 'HEAD'])
        if (headCheck.code !== 0) return `log: ${ref} · no commits`
        throw gitRunError('git_log', repo, `git log ${ref}`, result,
          'Check `ref` resolves (git_rev_parse) and `paths` are repository-relative.')
      }
      const lines = result.stdout.split('\n').filter((line) => line.trim() !== '')
      if (lines.length === 0) return `log: ${ref} · no commits`
      return truncate(`log: ${ref} · ${lines.length} commit(s)\n${lines.join('\n')}`, maxCharsFor(args.maxChars))
    },
    presentCall: (args) => ({ card: 'generic', title: `git log ${(args ?? {}).ref ?? 'HEAD'}`, kind: 'read' }),
  })
}

// ---------------------------------------------------------------------------
// git_show
// ---------------------------------------------------------------------------

/**
 * @returns {object} `git_show` tool definition.
 */
function createGitShow() {
  return defineGitTool({
    name: 'git_show',
    description:
      'Show one commit (metadata, stat and patch) or the full content of a file at a ref. Use it to inspect a specific commit or read an older version of a file.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: PATH_DESCRIPTION },
        ref: { type: 'string', description: 'Commit, branch, tag or HEAD to show.' },
        file: { type: 'string', description: 'Repository-relative file path; when set, only that file content at ref is shown.' },
        maxChars: { type: 'number', description: 'Maximum characters returned. Default 20000.' },
      },
      required: ['ref'],
    },
    async execute(args) {
      const repo = await resolveRepoTool('git_show', args)
      const ref = asText(args.ref)
      if (ref === '') throw toolError('git_show', 'ref is required (a commit sha, branch, tag or HEAD).')
      assertRefSafe('git_show', ref)
      const file = asText(args.file)
      await assertRefResolves(repo, ref, 'git_show')

      if (file !== '') {
        const result = await runGit(repo, ['show', `${ref}:${file}`])
        if (result.code !== 0) {
          throw gitRunError('git_show', repo, `git show ${ref}:${file}`, result,
            `Check \`file\` is a repository-relative path present in ${ref} (git_diff mode "commit" with paths shows changed files).`)
        }
        const content = result.stdout.replace(/\r?\n$/, '')
        if (content.includes('\u0000')) {
          return `show: ${ref} · file: ${file}\n\nbinary file — content not shown (${content.length} chars). Use git_diff mode "commit" with paths to inspect it.`
        }
        return truncate(`show: ${ref} · file: ${file}\n${content}`, maxCharsFor(args.maxChars))
      }

      const result = await runGit(repo, ['show', '--no-color', '--stat', '--format=fuller', '-U3', ref])
      if (result.code !== 0) {
        throw gitRunError('git_show', repo, `git show ${ref}`, result,
          'Check `ref` resolves with git_rev_parse.')
      }
      const body = result.stdout.replace(/\r?\n$/, '')
      const summary = `show: ${ref}`
      const budget = Math.max(1000, maxCharsFor(args.maxChars) - summary.length - 1)
      return `${summary}\n${truncate(body === '' ? '(empty commit)' : body, budget)}`
    },
    presentCall: (args) => ({ card: 'generic', title: `git show ${(args ?? {}).ref ?? ''}`.trim(), kind: 'read' }),
  })
}

// ---------------------------------------------------------------------------
// git_blame
// ---------------------------------------------------------------------------

/**
 * @returns {object} `git_blame` tool definition.
 */
function createGitBlame() {
  return defineGitTool({
    name: 'git_blame',
    description:
      'Show which commit, author and date last touched each line of a file (working-tree version by default, or a specific ref), optionally limited to a 1-based line range. Use it to attribute code before editing or to explain a specific line.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: PATH_DESCRIPTION },
        file: { type: 'string', description: 'Repository-relative file path to blame (required).' },
        ref: { type: 'string', description: 'Ref to blame from. Default "HEAD".' },
        startLine: { type: 'number', description: 'First line of the range (1-based).' },
        endLine: { type: 'number', description: 'Last line of the range (1-based, inclusive). Requires startLine.' },
        maxChars: { type: 'number', description: 'Maximum characters returned. Default 20000.' },
      },
      required: ['file'],
    },
    async execute(args) {
      const repo = await resolveRepoTool('git_blame', args)
      const file = asText(args.file)
      if (file === '') throw toolError('git_blame', 'file is required (a repository-relative path such as "src/app.js").')
      const refGiven = asText(args.ref) !== ''
      const ref = refGiven ? asText(args.ref) : 'HEAD'
      assertRefSafe('git_blame', ref)

      const hasStart = args.startLine !== undefined && args.startLine !== null && asText(String(args.startLine)) !== ''
      const hasEnd = args.endLine !== undefined && args.endLine !== null && asText(String(args.endLine)) !== ''
      const rangeArgs = []
      if (hasStart && hasEnd) {
        const start = clampNumber(args.startLine, { min: 1, max: 10000000, fallback: 1 })
        const end = clampNumber(args.endLine, { min: 1, max: 10000000, fallback: start })
        if (end < start) {
          throw toolError('git_blame', `endLine (${end}) must be greater than or equal to startLine (${start}).`)
        }
        rangeArgs.push('-L', `${start},${end}`)
      } else if (hasStart) {
        const start = clampNumber(args.startLine, { min: 1, max: 10000000, fallback: 1 })
        rangeArgs.push('-L', String(start))
      } else if (hasEnd) {
        throw toolError('git_blame', 'endLine requires startLine; pass both (e.g. startLine: 10, endLine: 40).')
      }

      await assertRefResolves(repo, ref, 'git_blame')
      // Without an explicit `ref` git blames the working-tree version, so line
      // numbers match the file the model is looking at; uncommitted lines are
      // attributed to "Not Committed Yet".
      const blameArgs = ['blame', '--date=short', '--abbrev=8', ...rangeArgs]
      if (refGiven) blameArgs.push(ref)
      blameArgs.push('--', file)
      const result = await runGit(repo, blameArgs)
      if (result.code !== 0) {
        throw gitRunError('git_blame', repo, `git blame ${file}@${ref}`, result,
          'Check `file` is repository-relative and present in the ref, and that the line range fits the file.')
      }
      const header = `blame: ${file}@${ref}`
      const lines = result.stdout.split('\n').filter((line) => line !== '').map(renderBlameLine)
      let note = ''
      if (!refGiven) {
        const dirty = await runGit(repo, ['diff', '--quiet', 'HEAD', '--', file])
        if (dirty.code === 1) {
          note = '\nnote: blaming the working-tree version; uncommitted lines are attributed to "Not Committed Yet". '
            + 'Pass `ref` to blame a committed revision instead.'
        }
      }
      if (lines.length === 0) return `${header}${note}\n(no lines)`
      return truncate(`${header}${note}\n${lines.join('\n')}`, maxCharsFor(args.maxChars))
    },
    presentCall: (args) => ({ card: 'generic', title: `git blame ${(args ?? {}).file ?? ''}`.trim(), kind: 'read' }),
  })
}

// ---------------------------------------------------------------------------
// git_grep
// ---------------------------------------------------------------------------

/**
 * @returns {object} `git_grep` tool definition.
 */
function createGitGrep() {
  return defineGitTool({
    name: 'git_grep',
    description:
      'Search tracked file contents with a regular expression (git grep -n) and return "path:line:text" matches. Use it to locate a symbol or string, then read the file with git_show or git_diff.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: PATH_DESCRIPTION },
        pattern: { type: 'string', description: 'Extended regular expression passed to git grep -e (required).' },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Limit the search to these repository-relative paths.',
        },
        caseSensitive: { type: 'boolean', description: 'Match case-sensitively. Default true.' },
        maxResults: { type: 'number', description: 'Maximum matches returned. Default 50.' },
      },
      required: ['pattern'],
    },
    async execute(args) {
      const repo = await resolveRepoTool('git_grep', args)
      const pattern = typeof args.pattern === 'string' ? args.pattern : ''
      if (pattern.trim() === '') throw toolError('git_grep', 'pattern is required (a regular expression for git grep -e).')
      const paths = asPaths(args.paths)
      const maxResults = clampNumber(args.maxResults, { min: 1, max: 5000, fallback: 50 })

      const grepArgs = ['grep', '-n', '--no-color']
      if (args.caseSensitive === false) grepArgs.push('-i')
      grepArgs.push('-e', pattern)
      if (paths.length > 0) grepArgs.push('--', ...paths)

      const result = await runGit(repo, grepArgs)
      if (result.code === 1) return `grep: no matches for "${pattern}"`
      if (result.code !== 0) {
        throw gitRunError('git_grep', repo, 'git grep', result,
          'Check `pattern` is a valid regular expression (escape special characters) and `paths` are repository-relative.')
      }
      const lines = result.stdout.split('\n').filter((line) => line !== '')
      const shown = lines.slice(0, maxResults)
      const header = `grep: ${lines.length} match(es) for "${pattern}"`
      const extra = lines.length > shown.length
        ? `\n… ${lines.length - shown.length} more match(es) not shown (raise maxResults or narrow paths/pattern)`
        : ''
      return truncate(`${header}\n${shown.join('\n')}${extra}`, DEFAULT_MAX_CHARS)
    },
    presentCall: (args) => ({ card: 'generic', title: `git grep ${(args ?? {}).pattern ?? ''}`.trim(), kind: 'read' }),
  })
}

// ---------------------------------------------------------------------------
// git_rev_parse
// ---------------------------------------------------------------------------

/**
 * @returns {object} `git_rev_parse` tool definition.
 */
function createGitRevParse() {
  return defineGitTool({
    name: 'git_rev_parse',
    description:
      'Resolve a ref to its commit sha and report the repository root, git directory, current branch and whether HEAD is detached. Use it to confirm a ref exists before git_diff, git_show or git_log.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: PATH_DESCRIPTION },
        ref: { type: 'string', description: 'Ref to resolve, e.g. "HEAD", "main", "v1.0". Default "HEAD".' },
      },
      required: [],
    },
    async execute(args) {
      const repo = await resolveRepoTool('git_rev_parse', args)
      const ref = asText(args.ref) === '' ? 'HEAD' : asText(args.ref)
      assertRefSafe('git_rev_parse', ref)

      const resolved = await runGit(repo, ['rev-parse', '--verify', '--quiet', ref])
      if (resolved.code !== 0) {
        const headResult = await runGit(repo, ['rev-parse', '--verify', '--quiet', 'HEAD'])
        const hint = headResult.code !== 0
          ? 'This repository has no commits yet, so HEAD and branch refs do not resolve; make a commit first.'
          : 'Pass a commit sha, branch, tag or HEAD; git_branch lists branches and git_log lists commits.'
        throw toolError('git_rev_parse', `cannot resolve ref "${ref}" in ${toPosix(repo.root)}. ${hint}`)
      }
      const sha = resolved.stdout.trim().split('\n')[0].trim()
      const headResult = await runGit(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])
      const workTreeResult = await runGit(repo, ['rev-parse', '--is-inside-work-tree'])
      const head = headResult.code === 0 && headResult.stdout.trim() !== '' ? headResult.stdout.trim() : '(no commits)'
      const insideWorkTree = workTreeResult.code === 0 && workTreeResult.stdout.trim() === 'true'

      const lines = [
        `repo: ${toPosix(repo.root)}`,
        `gitDir: ${toPosix(repo.gitDir)}`,
        `ref: ${ref}`,
        `sha: ${sha}`,
        `head: ${head}`,
        `detached: ${head === 'HEAD' ? 'yes' : 'no'}`,
        `insideWorkTree: ${insideWorkTree ? 'yes' : 'no'}`,
      ]
      return truncate(lines.join('\n'))
    },
    presentCall: (args) => ({ card: 'generic', title: `git rev-parse ${(args ?? {}).ref ?? 'HEAD'}`, kind: 'read' }),
  })
}

// ---------------------------------------------------------------------------
// git_repos
// ---------------------------------------------------------------------------

/**
 * Is this directory the top level of a working tree / repository?
 * @param {string} directory Absolute directory.
 * @returns {boolean} True when a `.git` entry (directory or file) exists.
 */
function hasGitEntry(directory) {
  return existsSync(path.join(directory, '.git'))
}

/**
 * Breadth-first repository discovery.
 * @param {string} root Absolute start directory.
 * @param {number} maxDepth Deepest level to inspect (root = 0).
 * @param {number} limit Maximum repositories to return.
 * @returns {Promise<string[]>} Absolute repository paths, sorted.
 */
async function discoverRepos(root, maxDepth, limit) {
  if (hasGitEntry(root)) return [root]
  const found = []
  let frontier = [root]
  for (let depth = 1; depth <= maxDepth && frontier.length > 0 && found.length < limit; depth += 1) {
    const next = []
    for (const directory of frontier) {
      let entries
      try {
        entries = await readdir(directory, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        if (IGNORED_DIRECTORY_NAMES.has(entry.name.toLowerCase())) continue
        const child = path.join(directory, entry.name)
        if (hasGitEntry(child)) {
          found.push(child)
          if (found.length >= limit) break
          continue
        }
        next.push(child)
      }
      if (found.length >= limit) break
    }
    frontier = next
  }
  found.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return found.slice(0, limit)
}

/**
 * @returns {object} `git_repos` tool definition.
 */
function createGitRepos() {
  return defineGitTool({
    name: 'git_repos',
    description:
      'Find git repositories under a directory (breadth-first, skipping .git/node_modules/dist/build and similar vendor directories). Use it to locate the correct `path` for the other git tools.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        root: { type: 'string', description: 'Directory to search (absolute, or relative to the workspace root).' },
        maxDepth: { type: 'number', description: 'How many directory levels below root to inspect, 0-6. Default 3.' },
        limit: { type: 'number', description: 'Maximum repositories returned. Default 50.' },
      },
      required: ['root'],
    },
    async execute(args) {
      const rootText = asText(args.root)
      if (rootText === '') throw toolError('git_repos', 'root is required (an absolute path or a path relative to the workspace root).')
      const root = normalizeInputPath(rootText)
      if (!existsSync(root)) {
        throw toolError('git_repos', `root does not exist: ${toPosix(root)}. Pass an existing directory to search.`)
      }
      if (!statSync(root).isDirectory()) {
        throw toolError('git_repos', `root is not a directory: ${toPosix(root)}. Pass the parent directory to search.`)
      }
      const maxDepth = clampNumber(args.maxDepth, { min: 0, max: 6, fallback: 3 })
      const limit = clampNumber(args.limit, { min: 1, max: 5000, fallback: 50 })
      const repos = await discoverRepos(root, maxDepth, limit)
      const lines = [`repos under ${toPosix(root)}: ${repos.length}`]
      if (repos.length === 0) {
        lines.push(`no git repositories found within ${maxDepth} level(s); raise maxDepth or pass a different root.`)
      } else {
        for (const repoPath of repos) lines.push(toPosix(repoPath))
      }
      return truncate(lines.join('\n'))
    },
    presentCall: (args) => ({ card: 'generic', title: `git repos ${(args ?? {}).root ?? ''}`.trim(), kind: 'read' }),
  })
}

// ---------------------------------------------------------------------------
// git_worktrees
// ---------------------------------------------------------------------------

/**
 * @returns {object} `git_worktrees` tool definition.
 */
function createGitWorktrees() {
  return defineGitTool({
    name: 'git_worktrees',
    description:
      'List the worktrees of a repository with their branch, HEAD sha and path; the first entry is the main worktree. Use it to see where branches are checked out on disk.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: PATH_DESCRIPTION },
      },
      required: [],
    },
    async execute(args) {
      const repo = await resolveRepoTool('git_worktrees', args)
      const result = await runGit(repo, ['worktree', 'list', '--porcelain'])
      if (result.code !== 0) {
        throw gitRunError('git_worktrees', repo, 'git worktree list', result,
          'Pass `path` as a repository root or a directory inside it.')
      }
      const worktrees = parseWorktreePorcelain(result.stdout)
      const lines = [`worktrees: ${worktrees.length}`]
      if (worktrees.length === 0) {
        lines.push('(git reported no worktrees for this repository)')
        return lines.join('\n')
      }
      worktrees.forEach((worktree, index) => {
        const labels = []
        if (worktree.bare) labels.push('bare')
        if (worktree.detached) labels.push('detached')
        if (worktree.locked) labels.push('locked')
        const marker = index === 0 ? '[main] ' : ''
        const branch = worktree.branch === null
          ? (worktree.detached ? 'detached' : 'unknown')
          : worktree.branch
        const suffix = labels.length > 0 ? ` · ${labels.join(' · ')}` : ''
        lines.push(`  ${marker}${toPosix(worktree.path)} · branch ${branch} · sha ${shortSha(worktree.head || '0000000')}${suffix}`)
      })
      return truncate(lines.join('\n'))
    },
    presentCall: () => ({ card: 'generic', title: 'git worktrees', kind: 'read' }),
  })
}

/**
 * Build the read-only tool set.
 * @returns {object[]} Nine tool definitions accepted by `ctx.tools.register`.
 */
export function createReadTools() {
  return [
    createGitStatus(),
    createGitDiff(),
    createGitLog(),
    createGitShow(),
    createGitBlame(),
    createGitGrep(),
    createGitRevParse(),
    createGitRepos(),
    createGitWorktrees(),
  ]
}
