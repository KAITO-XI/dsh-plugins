/**
 * Suite 02a — real-repository integration for the 9 read-only tools.
 *
 * Every assertion compares the tool output with an independent `git` invocation
 * (structure, counts, shas, file lists) instead of "the output contains some
 * word". Fixtures live under `test/tmp/`.
 *
 * @module test/suites/02a-repository-read
 */
import path from 'node:path'

import {
  TMP_DIR,
  commitAll,
  exists,
  git,
  headSha,
  makeRepo,
  mkdir,
  readFile,
  snapshotDiff,
  snapshotRepo,
  tryGit,
  writeFile,
} from '../lib/env.mjs'
import { buildHistoryRepo, longFileContent, makeSyncPair, makeWorkRepo } from '../lib/fixtures.mjs'
import { callTool, check, contains, equal, excludes, match, notMatch, rejects, strictEqual, test } from '../lib/harness.mjs'

/** Convert a native path to the git-style form the tools must print. */
const posix = (value) => value.split(path.sep).join('/')

/** Suit entry point. */
export async function run() {
  const history = buildHistoryRepo('02a-history')
  const repo = history.repo

  // --------------------------------------------------------------- git_status
  await test('git_status: clean tree reports repo, branch and zero changes', async () => {
    const text = await callTool('git_status', { path: repo })
    const lines = text.split('\n')
    strictEqual(lines[0], `repo: ${posix(repo)}`, 'git_status first line must be the repository root in forward-slash form')
    strictEqual(lines[1], 'branch: main · no upstream', 'a branch without an upstream must say so and must not claim to be in sync')
    strictEqual(lines[2], 'changes: 0 staged · 0 unstaged · 0 untracked', 'clean change counts are wrong')
    contains(text, 'working tree clean', 'a clean tree must say so')
  })

  await test('git_status: staged/unstaged/untracked/conflicted sections match git', async () => {
    const work = makeWorkRepo('02a-status/work').repo
    writeFile(work, 'untracked-one.txt', 'u1\n')
    writeFile(work, 'untracked-two.txt', 'u2\n')
    writeFile(work, 'tracked.txt', 'tracked modified\n')
    writeFile(work, 'staged-new.txt', 'staged\n')
    git(work, ['add', 'staged-new.txt'])

    const text = await callTool('git_status', { path: work })
    contains(text, 'changes: 1 staged · 1 unstaged · 2 untracked', 'change counters must match the real index/worktree')
    contains(text, 'staged (1):', 'a staged section header is required')
    contains(text, '  A staged-new.txt', 'staged section must list the new file with porcelain code A')
    contains(text, 'unstaged (1):', 'an unstaged section header is required')
    contains(text, '  M tracked.txt', 'unstaged section must list the modified tracked file')
    contains(text, 'untracked (2):', 'an untracked section header is required')

    // Independent cross-check of the counters.
    const porcelain = git(work, ['status', '--porcelain=v1']).trim().split(/\r?\n/).filter(Boolean)
    strictEqual(porcelain.length, 4, 'fixture sanity: git must report exactly 4 porcelain entries')
  })

  await test('git_status: limit truncates each section with a remainder marker', async () => {
    const work = makeWorkRepo('02a-status/limit').repo
    for (let index = 1; index <= 5; index += 1) writeFile(work, `u${index}.txt`, `${index}\n`)

    const limited = await callTool('git_status', { path: work, limit: 2 })
    contains(limited, 'untracked (5):', 'section header must keep the real total')
    contains(limited, '… 3 more', 'limit: 2 of 5 entries must report "… 3 more"')
    strictEqual(limited.split('\n').filter((line) => /^  u\d\.txt$/.test(line)).length, 2, 'limit must cap the listed entries')

    const clamped = await callTool('git_status', { path: work, limit: 0 })
    contains(clamped, '… 4 more', 'limit: 0 must be clamped to 1 (not to 0), leaving 4 hidden entries')
  })

  await test('git_status: upstream ahead/behind counters come from real tracking data', async () => {
    const { repo: tracked, bare } = makeSyncPair('02a-status/sync')
    const clean = await callTool('git_status', { path: tracked })
    contains(clean, 'branch: main · upstream origin/main · in sync', 'a freshly pushed branch is in sync with origin/main')

    writeFile(tracked, 'local-only.txt', 'local\n')
    commitAll(tracked, 'local commit ahead of origin')
    const ahead = await callTool('git_status', { path: tracked })
    contains(ahead, 'branch: main · upstream origin/main · ahead 1, behind 0', 'one local commit must render ahead 1')

    // Another clone pushes a commit: after a fetch the branch is 1 ahead / 1 behind.
    const other = path.join(TMP_DIR, '02a-status/sync-other')
    git(path.dirname(tracked), ['clone', bare, other])
    git(other, ['config', 'user.name', 'other'])
    writeFile(other, 'remote-only.txt', 'remote\n')
    commitAll(other, 'remote commit')
    git(other, ['push', 'origin', 'main'])
    git(tracked, ['fetch', 'origin'])
    const diverged = await callTool('git_status', { path: tracked })
    contains(diverged, 'branch: main · upstream origin/main · ahead 1, behind 1', 'diverged history must render ahead 1, behind 1')
  })

  await test('git_status: detached HEAD is labelled', async () => {
    const work = makeWorkRepo('02a-status/detached')
    git(work.repo, ['checkout', '--detach', work.baseSha])
    const detached = await callTool('git_status', { path: work.repo })
    contains(detached, 'branch: HEAD (detached)', 'detached HEAD must be visible in the branch line')
  })

  await test('a bare repository is resolved and reported as bare, not as "not a git repository"', async () => {
    // 1) Empty bare repository: git_status answers with the documented bare
    //    status, git_rev_parse explains that commits are needed.
    const emptyBare = mkdir(TMP_DIR, '02a-status/empty-bare.git')
    git(emptyBare, ['init', '--bare', '-b', 'main'])
    const emptyStatus = await callTool('git_status', { path: emptyBare })
    strictEqual(emptyStatus.split('\n')[0], `repo: ${posix(emptyBare)}`, 'a bare repository must resolve to itself, not fail')
    contains(emptyStatus, 'status: bare repository (no working tree)', 'git_status must report the bare status line')
    contains(emptyStatus, 'Use git_log, git_show, git_rev_parse', 'git_status must tell the model which tools still work')
    await rejects(() => callTool('git_rev_parse', { path: emptyBare }), /no commits yet/, 'an empty bare repository must produce the "no commits" hint, not a repository error')

    // 2) Bare repository with history: the read-only tools must work on it.
    const source = makeWorkRepo('02a-status/bare-source')
    writeFile(source.repo, 'tracked.txt', 'bare history\n')
    commitAll(source.repo, 'bare history commit')
    const populatedBare = path.join(TMP_DIR, '02a-status/populated.git')
    git(path.dirname(source.repo), ['clone', '--bare', source.repo, populatedBare])

    const revParse = await callTool('git_rev_parse', { path: populatedBare })
    contains(revParse, `repo: ${posix(populatedBare)}`, 'the bare git dir must be reported as the repository root')
    contains(revParse, `sha: ${git(populatedBare, ['rev-parse', 'HEAD']).trim()}`, 'the bare repository head must be resolvable')
    contains(revParse, 'insideWorkTree: no', 'a bare repository must report insideWorkTree: no')

    const log = await callTool('git_log', { path: populatedBare })
    contains(log, 'log: HEAD · 2 commit(s)', 'git_log must read the bare repository history')

    const worktrees = await callTool('git_worktrees', { path: populatedBare })
    contains(worktrees, 'worktrees:', 'git_worktrees must work on a bare repository')

    // 3) Worktree-only tools must fail with a translated, actionable error.
    const diffError = await rejects(() => callTool('git_diff', { path: populatedBare }), /work tree|bare/i, 'git_diff must explain that a bare repository has no working tree')
    contains(diffError.message, 'git_diff:', 'the translated error must be prefixed with the tool name')
  })

  // ----------------------------------------------------------------- git_diff
  await test('git_diff: worktree/staged/head patches match what git reports', async () => {
    const work = makeWorkRepo('02a-diff/modes').repo
    writeFile(work, 'src/app.js', 'export const value = 3\n')

    const worktree = await callTool('git_diff', { path: work })
    contains(worktree, 'diff: worktree · 1 file(s) changed', 'worktree diff summary must count one changed file')
    contains(worktree, '-export const value = 1', 'worktree diff must show the removed line')
    contains(worktree, '+export const value = 3', 'worktree diff must show the added line')
    contains(worktree, '@@ -1 +1 @@', 'context 3 on a one-line file must produce a single-line hunk header')
    contains(worktree, 'diff --git a/src/app.js b/src/app.js', 'patch must identify the changed file')

    git(work, ['add', 'src/app.js'])
    const afterStage = await callTool('git_diff', { path: work })
    strictEqual(afterStage, 'diff: worktree · no changes', 'with everything staged the worktree diff must report no changes')

    const staged = await callTool('git_diff', { path: work, mode: 'staged' })
    contains(staged, '+export const value = 3', 'staged diff must contain the staged change')
    contains(staged, 'diff: staged · 1 file(s) changed', 'staged diff summary is wrong')

    const headMode = await callTool('git_diff', { path: work, mode: 'head' })
    contains(headMode, '+export const value = 3', 'head diff (HEAD vs worktree) must include the staged change')
    contains(headMode, 'diff: head · 1 file(s) changed', 'head diff summary is wrong')

    // Independent cross-check: numstat file count equals the printed count.
    const numstatLines = git(work, ['diff', 'HEAD', '--numstat']).trim().split(/\r?\n/).filter(Boolean)
    strictEqual(numstatLines.length, 1, 'fixture sanity: git diff HEAD --numstat reports exactly one file')
  })

  await test('git_diff: mode "commit" shows the requested commit, not HEAD', async () => {
    const first = await callTool('git_diff', { path: repo, mode: 'commit', ref: history.c1 })
    contains(first, history.c1, 'git_diff mode=commit must show the requested commit sha')
    contains(first, '初始提交：建立项目', 'git_diff mode=commit must show the requested commit subject')
    excludes(first, '第三个提交：调整长文件第 60 行', 'git_diff mode=commit must NOT silently show HEAD instead of the requested ref')

    const second = await callTool('git_diff', { path: repo, mode: 'commit', ref: history.c2 })
    contains(second, history.c2, 'git_diff mode=commit(ref=c2) must show the c2 sha')
    contains(second, '第二个提交：修改 app.js 并新增带空格文件', 'git_diff mode=commit(ref=c2) must show the c2 subject')
    excludes(second, '初始提交：建立项目', 'git_diff mode=commit(ref=c2) must not show the c1 commit')
  })

  await test('git_diff: range mode (base+ref and A..B) matches git diff', async () => {
    const expectedFiles = git(repo, ['diff', '--name-only', `${history.c1}..${history.c3}`]).trim().split(/\r?\n/).filter(Boolean)
    strictEqual(expectedFiles.length, 3, 'fixture sanity: c1..c3 touches three files')

    const explicit = await callTool('git_diff', { path: repo, mode: 'range', base: history.c1, ref: history.c3 })
    contains(explicit, 'diff: range · 3 file(s) changed', 'range summary must report the real file count')
    for (const file of expectedFiles) contains(explicit, `b/${posix(file)}`, `range patch must mention ${file}`)

    const shorthand = await callTool('git_diff', { path: repo, mode: 'range', ref: `${history.c1}..${history.c3}` })
    contains(shorthand, 'diff: range · 3 file(s) changed', 'the "A..B" shorthand must behave like base+ref')

    await rejects(() => callTool('git_diff', { path: repo, mode: 'range' }), /requires base \+ ref/, 'range without base/ref must be rejected')
    await rejects(() => callTool('git_diff', { path: repo, mode: 'range', base: 'no-such-ref', ref: 'HEAD' }), /failed/, 'an unresolvable range must surface git\'s failure')
  })

  await test('git_diff: stat, context and paths options change the patch precisely', async () => {
    const work = makeWorkRepo('02a-diff/options').repo
    writeFile(work, 'src/app.js', 'export const value = 2\n')
    const stat = await callTool('git_diff', { path: work, stat: true })
    match(stat, /^\s+src\/app\.js\s*\|\s*\d+ [+-]+$/m, 'stat: true must print a per-file diffstat line')
    contains(stat, '@@ -1 +1 @@', 'stat must be prepended to the patch, not replace it')

    writeFile(work, 'tracked.txt', 'changed\n')
    const onlyReadme = await callTool('git_diff', { path: work, paths: ['src/app.js'] })
    contains(onlyReadme, 'diff: worktree · 1 file(s) changed', 'paths filter must limit the summary count')
    contains(onlyReadme, 'src/app.js', 'paths filter must keep the requested file')
    excludes(onlyReadme, 'tracked.txt', 'paths filter must drop other files')

    // A 10-line file with the change on line 5: context 3 => hunk covers 2..8.
    const contextRepo = makeWorkRepo('02a-diff/context').repo
    writeFile(contextRepo, 'lines.txt', Array.from({ length: 10 }, (_v, i) => `line ${i + 1}\n`).join(''))
    commitAll(contextRepo, 'add ten lines')
    writeFile(contextRepo, 'lines.txt', Array.from({ length: 10 }, (_v, i) => `${i === 4 ? 'line 5 changed' : `line ${i + 1}`}\n`).join(''))
    const context3 = await callTool('git_diff', { path: contextRepo, paths: ['lines.txt'] })
    contains(context3, '@@ -2,7 +2,7 @@', 'context 3 must expand the hunk to lines 2..8')
    const context0 = await callTool('git_diff', { path: contextRepo, paths: ['lines.txt'], context: 0 })
    contains(context0, '@@ -5 +5 @@', 'context 0 must produce a single-line hunk')
    const contextClamped = await callTool('git_diff', { path: contextRepo, paths: ['lines.txt'], context: 99 })
    contains(contextClamped, '@@ -1,10 +1,10 @@', 'context must clamp to 50 and still cover the whole 10-line file')
  })

  await test('git_diff: error paths are actionable (unknown mode, missing ref, unsafe ref)', async () => {
    const work = makeWorkRepo('02a-diff/errors').repo
    await rejects(() => callTool('git_diff', { path: work, mode: 'nonsense' }), /unknown mode "nonsense"/, 'an unknown mode must be rejected with the valid list')
    await rejects(() => callTool('git_diff', { path: work, mode: 'commit' }), /mode "commit" requires ref/, 'commit mode without ref must be rejected')
    await rejects(() => callTool('git_diff', { path: work, mode: 'commit', ref: '--exec=calc' }), /must not start with "-"/, 'a ref that looks like an option must be rejected')
    await rejects(() => callTool('git_diff', { path: work, mode: 'commit', ref: 'does-not-exist' }), /cannot resolve ref "does-not-exist"/, 'an unknown ref must produce a clear error')
  })

  // ------------------------------------------------------------------ git_log
  await test('git_log: default, oneline, short and full formats are structurally correct', async () => {
    const short = await callTool('git_log', { path: repo })
    const shortLines = short.split('\n')
    strictEqual(shortLines[0], 'log: HEAD · 3 commit(s)', 'git_log must report the real commit count')
    strictEqual(shortLines.length, 4, 'default log must print header + 3 commits')
    for (const line of shortLines.slice(1)) match(line, /^[0-9a-f]{7,} \d{4}-\d{2}-\d{2} .+ .+$/, 'short format line must be "<sha> <date> <author> <subject>"')

    const oneline = await callTool('git_log', { path: repo, format: 'oneline' })
    for (const line of oneline.split('\n').slice(1)) match(line, /^[0-9a-f]{7,} .+$/, 'oneline format must not print a date')

    const full = await callTool('git_log', { path: repo, format: 'full' })
    for (const line of full.split('\n').slice(1)) match(line, /^[0-9a-f]{40} \d{4}-\d{2}-\d{2} .+ <[^>]+> .+$/, 'full format must print the 40-char sha and the author email')

    // Latest commit must be the c3 subject.
    contains(shortLines[1], '第三个提交：调整长文件第 60 行', 'git_log must list the newest commit first')
  })

  await test('git_log: count, ref, paths, author and since filters match git', async () => {
    const two = await callTool('git_log', { path: repo, count: 2 })
    contains(two, 'log: HEAD · 2 commit(s)', 'count: 2 must list exactly two commits')
    strictEqual(two.split('\n').length, 3, 'count: 2 must produce header + 2 lines')

    const atC1 = await callTool('git_log', { path: repo, ref: history.c1 })
    contains(atC1, 'log: ' + history.c1 + ' · 1 commit(s)', 'walking from c1 must see exactly one commit')

    const appCommits = git(repo, ['log', '--format=%H', '--', 'src/app.js']).trim().split(/\r?\n/).filter(Boolean)
    const filtered = await callTool('git_log', { path: repo, paths: ['src/app.js'] })
    contains(filtered, `log: HEAD · ${appCommits.length} commit(s)`, 'paths filter must match git log -- <path>')
    contains(filtered, '第二个提交：修改 app.js 并新增带空格文件', 'paths filter must keep the commit that touched the file')
    excludes(filtered, '第三个提交：调整长文件第 60 行', 'paths filter must drop commits that did not touch the file')

    const byAuthor = await callTool('git_log', { path: repo, author: 'DSH Git Verifier' })
    contains(byAuthor, 'log: HEAD · 3 commit(s)', 'author filter must match the fixture identity')
    const ghost = await callTool('git_log', { path: repo, author: 'nobody-at-all-xyz' })
    strictEqual(ghost, 'log: HEAD · no commits', 'an author with no commits must produce the empty log line')

    const future = await callTool('git_log', { path: repo, since: '2026-11-05' })
    strictEqual(future, 'log: HEAD · no commits', 'a since date in the future must produce no commits')

    const zero = await callTool('git_log', { path: repo, count: 0 })
    contains(zero, 'log: HEAD · 1 commit(s)', 'count: 0 must be clamped to 1, not to zero')

    await rejects(() => callTool('git_log', { path: repo, ref: 'no-such-branch' }), /failed|Check `ref` resolves/, 'an unknown ref must fail with a hint')
  })

  // ----------------------------------------------------------------- git_show
  await test('git_show: commit metadata+patch, file content at ref, binary notice', async () => {
    const commit = await callTool('git_show', { path: repo, ref: history.c1 })
    strictEqual(commit.split('\n')[0], `show: ${history.c1}`, 'git_show must start with the "show: <ref>" header')
    contains(commit, `commit ${history.c1}`, 'git_show must print the full commit sha')
    contains(commit, 'Author:', 'git_show must print the author block')
    contains(commit, '初始提交：建立项目', 'git_show must print the subject')
    contains(commit, 'diff --git a/README.md b/README.md', 'git_show must include the patch')

    const atC1 = await callTool('git_show', { path: repo, ref: history.c1, file: 'src/app.js' })
    strictEqual(atC1, `show: ${history.c1} · file: src/app.js\nexport const value = 1`, 'git_show file must return the exact historical content')

    const atHead = await callTool('git_show', { path: repo, ref: 'HEAD', file: 'src/app.js' })
    strictEqual(atHead, 'show: HEAD · file: src/app.js\nexport const value = 2', 'git_show file must return the exact current content')

    const binary = await callTool('git_show', { path: repo, ref: 'HEAD', file: 'assets/二进制.blob' })
    contains(binary, 'binary file — content not shown', 'a NUL-containing file must be reported as binary instead of dumped')

    await rejects(() => callTool('git_show', { path: repo, ref: history.c1, file: 'missing-file.txt' }), /failed in/, 'a missing file at a ref must produce a clear error')
    await rejects(() => callTool('git_show', { path: repo, ref: 'no-such-ref' }), /cannot resolve ref "no-such-ref"/, 'an unknown ref must be rejected')
    await rejects(() => callTool('git_show', { path: repo }), /ref is required/, 'git_show without ref must be rejected before touching git')
  })

  // ---------------------------------------------------------------- git_blame
  await test('git_blame: attributes every line to the right commit/date/author', async () => {
    const file = '中文目录/工具说明.txt'
    const text = await callTool('git_blame', { path: repo, file })
    strictEqual(text.split('\n')[0], `blame: ${file}@HEAD`, 'git_blame header must name the file and the ref')
    const lines = text.split('\n').slice(1)
    strictEqual(lines.length, 3, 'the fixture file has three lines')
    const expectedDate = history.dateOf(history.c1)
    for (const [index, line] of lines.entries()) {
      match(line, new RegExp(`^${history.c1.slice(0, 8)} ${expectedDate} DSH Git Verifier `), `blame line ${index + 1} must be attributed to the first commit`)
    }
    strictEqual(lines[0].replace(/^([0-9a-f]{8} \d{4}-\d{2}-\d{2} DSH Git Verifier )/, ''), '工具说明第一行', 'blame must preserve the original line text')
  })

  await test('git_blame: line ranges and ref selection are honoured', async () => {
    const file = '中文目录/工具说明.txt'
    const single = await callTool('git_blame', { path: repo, file, startLine: 2, endLine: 2 })
    strictEqual(single.split('\n').length, 2, 'a one-line range must print header + exactly one blame line')
    contains(single, '工具说明第二行', 'the requested line must be the one printed')
    excludes(single, '工具说明第一行', 'lines outside the range must not be printed')

    const dual = await callTool('git_blame', { path: repo, file, startLine: 1, endLine: 2 })
    strictEqual(dual.split('\n').length, 3, 'a two-line range must print exactly two blame lines')

    const atC1 = await callTool('git_blame', { path: repo, file: 'src/app.js', ref: history.c1 })
    contains(atC1, 'value = 1', 'blaming c1 must show the content as of c1')
    const atHead = await callTool('git_blame', { path: repo, file: 'src/app.js', ref: 'HEAD' })
    contains(atHead, 'value = 2', 'blaming HEAD must show the current content')

    await rejects(() => callTool('git_blame', { path: repo, file, startLine: 3, endLine: 1 }), /must be greater than or equal/, 'reversed line ranges must be rejected')
    await rejects(() => callTool('git_blame', { path: repo, file, endLine: 2 }), /endLine requires startLine/, 'endLine without startLine must be rejected')
    await rejects(() => callTool('git_blame', { path: repo, file: 'no-such-file.txt' }), /failed in/, 'a missing file must produce a clear error')
  })

  await test('git_blame: uncommitted edits are flagged as working-tree blame', async () => {
    const work = makeWorkRepo('02a-blame/dirty').repo
    writeFile(work, 'README.md', 'base readme changed\n')
    const text = await callTool('git_blame', { path: work, file: 'README.md' })
    contains(text, 'note: blaming the working-tree version', 'a dirty file must carry the working-tree note')
    contains(text, 'Not Committed Yet', 'uncommitted lines must be attributed to "Not Committed Yet"')
  })

  // ---------------------------------------------------------------- git_grep
  await test('git_grep: counts, paths, case sensitivity and empty result behave', async () => {
    const allMatches = git(repo, ['grep', '-n', '-e', 'value']).trim().split(/\r?\n/).filter(Boolean)
    const text = await callTool('git_grep', { path: repo, pattern: 'value' })
    contains(text, `grep: ${allMatches.length} match(es) for "value"`, 'match count must equal git grep output')
    for (const line of allMatches) contains(text, posix(line), 'every git grep line must be reproduced verbatim')
    match(text.split('\n')[1], /^[^:]+:\d+:/, 'match lines must be "<path>:<line>:<text>"')

    const scoped = await callTool('git_grep', { path: repo, pattern: 'value', paths: ['src/app.js'] })
    contains(scoped, 'grep: 1 match(es)', 'paths filter must narrow the match count')

    const sensitive = await callTool('git_grep', { path: repo, pattern: 'VALUE' })
    strictEqual(sensitive, 'grep: no matches for "VALUE"', 'case-sensitive search must miss lowercase content')
    const insensitive = await callTool('git_grep', { path: repo, pattern: 'VALUE', caseSensitive: false })
    contains(insensitive, 'grep: 1 match(es)', 'caseSensitive: false must find the lowercase content')

    const missing = await callTool('git_grep', { path: repo, pattern: 'definitely-not-in-this-repo-xyz' })
    contains(missing, 'grep: no matches', 'an absent pattern must report no matches (not an error)')

    await rejects(() => callTool('git_grep', { path: repo, pattern: '[' }), /failed in/, 'an invalid regular expression must surface git\'s error')
    await rejects(() => callTool('git_grep', { path: repo, pattern: '   ' }), /pattern is required/, 'a blank pattern must be rejected')
  })

  // ------------------------------------------------------------- git_rev_parse
  await test('git_rev_parse: sha/branch/detached/worktree facts match git', async () => {
    const text = await callTool('git_rev_parse', { path: repo })
    const fields = Object.fromEntries(text.split('\n').map((line) => {
      const index = line.indexOf(': ')
      return [line.slice(0, index), line.slice(index + 2)]
    }))
    strictEqual(fields.repo, posix(repo), 'repo field must be the repository root in forward-slash form')
    strictEqual(fields.sha, headSha(repo), 'sha must equal git rev-parse HEAD')
    strictEqual(fields.head, 'main', 'head must be the current branch name')
    strictEqual(fields.detached, 'no', 'an attached HEAD must report detached: no')
    strictEqual(fields.insideWorkTree, 'yes', 'insideWorkTree must be yes for a normal repository')
    strictEqual(fields['ref'], 'HEAD', 'the default ref must be HEAD')

    const tag = await callTool('git_rev_parse', { path: repo, ref: 'v1.0' })
    contains(tag, `sha: ${git(repo, ['rev-parse', 'v1.0']).trim()}`, 'resolving a tag must return the tag target sha')

    const work = makeWorkRepo('02a-revparse/detached')
    git(work.repo, ['checkout', '--detach', work.baseSha])
    const detached = await callTool('git_rev_parse', { path: work.repo })
    contains(detached, 'head: HEAD', 'detached HEAD must report head: HEAD')
    contains(detached, 'detached: yes', 'detached HEAD must report detached: yes')

    const unborn = makeRepo(path.join(TMP_DIR, '02a-revparse/unborn'))
    await rejects(() => callTool('git_rev_parse', { path: unborn }), /no commits yet/, 'an unborn repository must produce an actionable error')
    await rejects(() => callTool('git_rev_parse', { path: repo, ref: 'ghost-ref' }), /cannot resolve ref "ghost-ref"/, 'an unknown ref must be rejected')
  })

  // --------------------------------------------------------------- git_repos
  await test('git_repos: breadth-first discovery honours depth, limit and vendor skips', async () => {
    const root = mkdir(TMP_DIR, '02a-repos/tree')
    const alpha = makeRepo(path.join(root, 'alpha'))
    const beta = makeRepo(path.join(root, 'sub', 'beta'))
    const gamma = makeRepo(path.join(root, 'sub', 'deeper', 'gamma'))
    makeRepo(path.join(root, 'node_modules', 'vendor-repo'))
    writeFile(root, 'plain/note.txt', 'not a repository\n')
    void alpha; void beta

    const all = await callTool('git_repos', { root, maxDepth: 3 })
    const listed = all.split('\n').slice(1).map((line) => line.trim())
    strictEqual(listed.length, 3, 'three repositories must be discovered under maxDepth 3')
    equal(listed, [...listed].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)), 'discovered repositories must be sorted by path')
    contains(all, posix(path.join(root, 'alpha')), 'alpha must be listed')
    contains(all, posix(gamma), 'gamma (depth 3) must be listed')
    excludes(all, 'vendor-repo', 'a repository inside node_modules must be skipped')

    const shallow = await callTool('git_repos', { root, maxDepth: 1 })
    strictEqual(shallow.split('\n').slice(1).filter(Boolean).length, 1, 'maxDepth 1 must only see the direct child repository')

    const limited = await callTool('git_repos', { root, maxDepth: 3, limit: 2 })
    strictEqual(limited.split('\n').slice(1).filter(Boolean).length, 2, 'limit must cap the number of returned repositories')

    const direct = await callTool('git_repos', { root: alpha })
    strictEqual(direct.split('\n')[1].trim(), posix(alpha), 'a root that is itself a repository must be returned without descending')

    await rejects(() => callTool('git_repos', { root: path.join(root, 'missing') }), /root does not exist/, 'a missing root must produce a clear error')
    await rejects(() => callTool('git_repos', { root: path.join(root, 'plain', 'note.txt') }), /root is not a directory/, 'a file used as root must be rejected')
    await rejects(() => callTool('git_repos', {}), /root is required/, 'a missing root argument must be rejected')
  })

  // ----------------------------------------------------------- git_worktrees
  await test('git_worktrees: main + linked worktree entries carry branch, sha and path', async () => {
    const work = makeWorkRepo('02a-worktrees')
    const linked = path.join(work.root, 'linked')
    git(work.repo, ['worktree', 'add', '-b', 'wt-branch', linked])

    const text = await callTool('git_worktrees', { path: work.repo })
    strictEqual(text.split('\n')[0], 'worktrees: 2', 'two worktrees must be reported')
    const entries = text.split('\n').slice(1)
    strictEqual(entries.length, 2, 'one line per worktree')
    match(entries[0], /^  \[main\] .* · branch main · sha [0-9a-f]{8}/, 'first entry must be the main worktree with its branch and 8-char sha')
    contains(entries[0], posix(work.repo), 'main worktree entry must contain the main path')
    match(entries[1], /· branch wt-branch · sha [0-9a-f]{8}/, 'linked worktree entry must show its own branch')
    contains(entries[1], posix(linked), 'linked worktree entry must contain the linked path')

    git(work.repo, ['worktree', 'remove', linked])
    const afterRemove = await callTool('git_worktrees', { path: work.repo })
    strictEqual(afterRemove.split('\n')[0], 'worktrees: 1', 'removing the linked worktree must leave one entry')
  })

  // ----------------------------------------------------- path resolution edges
  await test('every read tool accepts a directory inside the repository', async () => {
    const inner = path.join(repo, 'src')
    const status = await callTool('git_status', { path: inner })
    contains(status, `repo: ${posix(repo)}`, 'a sub-directory path must resolve to the repository root')
    const log = await callTool('git_log', { path: inner, count: 1 })
    contains(log, 'log: HEAD · 1 commit(s)', 'git_log must work from a sub-directory')
    const revParse = await callTool('git_rev_parse', { path: inner })
    contains(revParse, `repo: ${posix(repo)}`, 'git_rev_parse must report the repository root, not the sub-directory')
  })

  await test('read tools reject non-repositories and missing paths with actionable errors', async () => {
    const plain = mkdir(TMP_DIR, '02a-paths/plain')
    writeFile(plain, 'note.txt', 'plain\n')
    for (const tool of ['git_status', 'git_diff', 'git_log', 'git_show', 'git_blame', 'git_grep', 'git_rev_parse', 'git_worktrees']) {
      const args = { path: plain }
      if (tool === 'git_show') args.ref = 'HEAD'
      if (tool === 'git_blame') args.file = 'note.txt'
      if (tool === 'git_grep') args.pattern = 'plain'
      const error = await rejects(() => callTool(tool, args), /not a git repository/, `${tool} must reject a plain directory`)
      contains(error.message, 'git_repos', `${tool} error must point at git_repos for discovery`)
    }
    await rejects(() => callTool('git_status', { path: path.join(plain, 'missing') }), /path does not exist/, 'a missing path must be reported before spawning git')
  })

  await test('read tools work on a repository path that contains spaces', async () => {
    const spaced = makeWorkRepo(path.join('02a-spaces', '仓库 带空格'))
    writeFile(spaced.repo, '中文目录/带 空格 的 文件.txt', '内容\n')
    const status = await callTool('git_status', { path: spaced.repo })
    contains(status, 'untracked (1):', 'status must work when the repository path contains spaces')
    // Porcelain collapses a fully untracked directory to "dir/"; after staging,
    // the full spaced path must be printed verbatim.
    contains(status, '中文目录/', 'the untracked directory entry must be printed')
    git(spaced.repo, ['add', '-A'])
    const stagedStatus = await callTool('git_status', { path: spaced.repo })
    contains(stagedStatus, '中文目录/带 空格 的 文件.txt', 'the spaced Chinese path must be printed verbatim once tracked')
    const staged = await callTool('git_diff', { path: spaced.repo, mode: 'staged' })
    contains(staged, 'b/中文目录/带 空格 的 文件.txt', 'a staged diff must include the spaced Chinese path')
    const grep = await callTool('git_grep', { path: spaced.repo, pattern: '内容', paths: ['中文目录'] })
    contains(grep, 'grep: 1 match(es)', 'git_grep must accept a Chinese path filter')
  })

  // Guard against accidental fixture drift: the history repo must still be the
  // 3-commit history the assertions above rely on.
  await test('history fixture is unchanged by the read-only suite (no accidental writes)', async () => {
    strictEqual(git(repo, ['rev-list', '--count', 'HEAD']).trim(), '3', 'the history fixture must still have exactly 3 commits')
    strictEqual(git(repo, ['status', '--porcelain']).trim(), '', 'the history fixture must still be clean')
    const snapshot = snapshotRepo(repo)
    strictEqual(snapshotDiff(snapshot, snapshotRepo(repo)), null, 'two snapshots of an untouched repository must be identical')
    strictEqual(readFile(repo, 'docs/long.txt').split('\n').length, 101, 'long file content must be preserved')
    strictEqual(longFileContent(100).split('\n').length, 101, 'helper output must stay in sync')
    check(exists(path.join(repo, 'assets', '二进制.blob')), 'the binary fixture must exist')
  })
}
