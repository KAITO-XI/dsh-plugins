/**
 * Suite 07 — robustness: truncation arithmetic, argument clamping, fast network
 * failure, statelessness and empty-repository edges.
 *
 * The truncation tests assert the exact character arithmetic instead of merely
 * "the marker is present", so an off-by-one or a wrong budget cannot pass.
 *
 * @module test/suites/07-robustness
 */
import path from 'node:path'

import { TMP_DIR, commitAll, git, headSha, makeRepo, mkdir, readFile, snapshotDiff, snapshotRepo, writeFile } from '../lib/env.mjs'
import { makeSyncPair, makeWorkRepo } from '../lib/fixtures.mjs'
import { callTool, check, contains, equal, excludes, match, notMatch, rejects, strictEqual, test } from '../lib/harness.mjs'

/** Parse the truncation note appended by `truncate()`. */
const TRUNCATION_NOTE = /… \[output truncated\] \((\d+) chars total, limit (\d+)\)$/

/** Build one very large text file (≈250k chars) to exercise the hard ceiling. */
function bigFileLines(count) {
  return Array.from({ length: count }, (_value, index) => `row ${String(index + 1).padStart(5, '0')} — padding text to grow the file size\n`).join('')
}

/** Suite entry point. */
export async function run() {
  // ------------------------------------------------------------- truncation
  await test('git_show file truncation keeps the head and reports exact arithmetic', async () => {
    const work = makeWorkRepo('07-truncation/show')
    const content = bigFileLines(800) // ~56 KB
    writeFile(work.repo, 'big.txt', content)
    commitAll(work.repo, 'add big file')
    const header = `show: HEAD · file: big.txt\n`
    const fullText = `${header}${content.replace(/\r?\n$/, '')}`

    const limited = await callTool('git_show', { path: work.repo, ref: 'HEAD', file: 'big.txt', maxChars: 2000 })
    const note = TRUNCATION_NOTE.exec(limited)
    check(note !== null, `a 56 KB file with maxChars: 2000 must carry a truncation note, got: ${limited.slice(-200)}`)
    strictEqual(Number(note[2]), 2000, 'the note must report the effective limit')
    strictEqual(Number(note[1]), fullText.length, 'the note must report the exact total character count of the untruncated text')
    strictEqual(limited.slice(0, 2000), fullText.slice(0, 2000), 'the truncated output must be an exact prefix of the untruncated text')
    check(limited.length > 2000 && limited.length < 2000 + 100, 'the truncated output must only exceed the limit by the note itself')

    const clampedLow = await callTool('git_show', { path: work.repo, ref: 'HEAD', file: 'big.txt', maxChars: 10 })
    const lowNote = TRUNCATION_NOTE.exec(clampedLow)
    check(lowNote !== null, 'maxChars below the floor must still truncate')
    strictEqual(Number(lowNote[2]), 1000, 'maxChars: 10 must be clamped up to the 1000-character floor')
  })

  await test('maxChars above the hard ceiling is clamped to 200000', async () => {
    const work = makeWorkRepo('07-truncation/ceiling')
    // ~235k characters, above HARD_MAX_CHARS.
    writeFile(work.repo, 'huge.txt', bigFileLines(5000))
    commitAll(work.repo, 'add huge file')
    const limited = await callTool('git_show', { path: work.repo, ref: 'HEAD', file: 'huge.txt', maxChars: 500000 })
    const note = TRUNCATION_NOTE.exec(limited)
    check(note !== null, 'a 230 KB file must be truncated even with maxChars: 500000')
    strictEqual(Number(note[2]), 200000, 'the effective limit must be clamped to HARD_MAX_CHARS (200000)')
  })

  await test('git_diff keeps the summary line and truncates the patch body', async () => {
    const work = makeWorkRepo('07-truncation/diff')
    const original = bigFileLines(800)
    writeFile(work.repo, 'big.txt', original)
    commitAll(work.repo, 'add big file')
    // Rewrite every line so the patch is far larger than the character budget.
    writeFile(work.repo, 'big.txt', original.replaceAll('row ', 'ROW '))

    const limited = await callTool('git_diff', { path: work.repo, maxChars: 1500 })
    strictEqual(limited.split('\n')[0], 'diff: worktree · 1 file(s) changed', 'the summary line must survive truncation')
    match(limited, TRUNCATION_NOTE, 'the patch body must be truncated with the numeric note')
    const note = TRUNCATION_NOTE.exec(limited)
    check(Number(note[2]) >= 1000, 'the budget must never fall below the 1000-character floor')
  })

  // --------------------------------------------------------- argument bounds
  await test('git_grep maxResults truncates the list but keeps the true count', async () => {
    const work = makeWorkRepo('07-bounds/grep')
    writeFile(work.repo, 'matches.txt', 'needle one\nneedle two\nneedle three\nneedle four\n')
    commitAll(work.repo, 'add matches')
    const text = await callTool('git_grep', { path: work.repo, pattern: 'needle', maxResults: 2 })
    contains(text, 'grep: 4 match(es) for "needle"', 'the header must keep the real match count')
    contains(text, '… 2 more match(es) not shown', 'two of four matches must be hidden')
    strictEqual(text.split('\n').filter((line) => line.includes('matches.txt:')).length, 2, 'exactly maxResults lines may be listed')

    const clamped = await callTool('git_grep', { path: work.repo, pattern: 'needle', maxResults: 0 })
    contains(clamped, '… 3 more match(es) not shown', 'maxResults: 0 must clamp to 1')
  })

  await test('numeric arguments are clamped/coerced instead of crashing', async () => {
    const work = makeWorkRepo('07-bounds/numeric')
    for (let index = 1; index <= 3; index += 1) writeFile(work.repo, `f${index}.txt`, `${index}\n`)
    const statusLimitNull = await callTool('git_status', { path: work.repo, limit: null })
    contains(statusLimitNull, 'untracked (3):', 'limit: null must fall back to the default and keep the section total')

    const logString = await callTool('git_log', { path: work.repo, count: '1' })
    contains(logString, 'log: HEAD · 1 commit(s)', 'a numeric string count must be coerced, not rejected')

    const diffContextJunk = await callTool('git_diff', { path: work.repo, context: 'abc' })
    strictEqual(diffContextJunk, 'diff: worktree · no changes', 'a non-numeric context must fall back to the default')

    writeFile(work.repo, 'multi.txt', 'one\ntwo\nthree\n')
    commitAll(work.repo, 'add multi')
    writeFile(work.repo, 'multi.txt', 'one\nTWO\nthree\n')
    const contextJunk = await callTool('git_diff', { path: work.repo, paths: ['multi.txt'], context: 'abc' })
    contains(contextJunk, '@@ -1,3 +1,3 @@', 'a non-numeric context must fall back to 3')

    const unknownProperty = await callTool('git_status', { path: work.repo, thisIsNotAParameter: true })
    contains(unknownProperty, 'changes:', 'unknown extra arguments must be ignored at runtime, not crash the tool')
  })

  await test('git_status limit is clamped to a sane range', async () => {
    const work = makeWorkRepo('07-bounds/status-limit')
    for (let index = 1; index <= 4; index += 1) writeFile(work.repo, `u${index}.txt`, `${index}\n`)
    const clampedHigh = await callTool('git_status', { path: work.repo, limit: 999999 })
    contains(clampedHigh, 'untracked (4):', 'a huge limit must be clamped but keep the section total')
    strictEqual(clampedHigh.split('\n').filter((line) => /^  u\d\.txt$/.test(line)).length, 4, 'a huge limit must still list every entry')
  })

  // --------------------------------------------------------- network failure
  await test('git_sync fails fast and actionably against an unreachable remote', async () => {
    const { repo } = makeSyncPair('07-network/unreachable')
    git(repo, ['remote', 'set-url', 'origin', 'https://no-such-host.invalid/team/repo.git'])
    const before = snapshotRepo(repo)
    const startedAt = Date.now()
    const error = await rejects(
      () => callTool('git_sync', { path: repo, action: 'fetch' }),
      /not reachable|requires credentials|timed out/i,
      'an unreachable remote must fail with a diagnosis, not a hang',
    )
    const elapsedMs = Date.now() - startedAt
    check(elapsedMs < 60000, `the fetch must fail fast (took ${elapsedMs}ms)`)
    contains(error.message, 'git_sync:', 'the error must be prefixed with the tool name')
    contains(error.message, 'no-such-host.invalid', 'the error must name the unreachable remote')
    strictEqual(snapshotDiff(before, snapshotRepo(repo)), null, 'a failed fetch must not change repository state')

    await rejects(
      () => callTool('git_sync', { path: repo, action: 'push', remote: 'missing-remote' }),
      /remote "missing-remote" is not configured/,
      'a push to an unconfigured remote must be rejected before git runs',
    )
  })

  // ------------------------------------------------------------ statelessness
  await test('repeated read calls are byte-identical (no state residue)', async () => {
    const { repo } = makeWorkRepo('07-stateless/repeat')
    writeFile(repo, 'README.md', 'dirty\n')
    const pairs = [
      ['git_status', { path: repo }],
      ['git_log', { path: repo }],
      ['git_rev_parse', { path: repo }],
      ['git_diff', { path: repo }],
      ['git_worktrees', { path: repo }],
    ]
    for (const [tool, args] of pairs) {
      const first = await callTool(tool, args)
      const second = await callTool(tool, args)
      strictEqual(second, first, `${tool} must be deterministic and stateless across calls`)
    }
    strictEqual(git(repo, ['status', '--porcelain']).replace(/\r?\n$/, ''), ' M README.md', 'the fixture must still be dirty after the repeated reads')
  })

  await test('failed calls leave no residue in the next call', async () => {
    const work = makeWorkRepo('07-stateless/failed')
    await rejects(() => callTool('git_commit', { path: work.repo, message: 'nothing staged' }), /no staged changes/, 'the commit must fail')
    const status = await callTool('git_status', { path: work.repo })
    contains(status, 'working tree clean', 'a failed commit must not dirty the tree')
    strictEqual(headSha(work.repo), work.baseSha, 'a failed commit must not move HEAD')

    await rejects(() => callTool('git_reset', { path: work.repo, mode: 'hard' }), /requires confirm: true/, 'the hard reset must be refused')
    const after = await callTool('git_rev_parse', { path: work.repo })
    contains(after, `sha: ${work.baseSha}`, 'a refused reset must not move HEAD')
  })

  // ------------------------------------------------------------ empty repos
  await test('an empty repository (no commits) degrades gracefully', async () => {
    const repo = makeRepo(path.join(mkdir(TMP_DIR, '07-empty'), 'repo'))
    writeFile(repo, 'untracked.txt', 'u\n')

    const status = await callTool('git_status', { path: repo })
    contains(status, 'changes: 0 staged · 0 unstaged · 1 untracked', 'git_status must work before the first commit')
    strictEqual(await callTool('git_log', { path: repo }), 'log: HEAD · no commits', 'git_log must report no commits instead of failing')
    strictEqual(await callTool('git_diff', { path: repo }), 'diff: worktree · no changes', 'git_diff must report no changes (untracked files are not a diff)')
    await rejects(() => callTool('git_diff', { path: repo, mode: 'head' }), /no commits yet/, 'mode "head" must explain that a commit is required')
    await rejects(() => callTool('git_show', { path: repo, ref: 'HEAD' }), /no commits yet/, 'git_show must explain that a commit is required')
    await rejects(() => callTool('git_blame', { path: repo, file: 'untracked.txt' }), /no commits yet/, 'git_blame must explain that a commit is required')

    // Staging works before the first commit, and unstage works on an unborn branch.
    await callTool('git_stage', { path: repo, all: true })
    const unstaged = await callTool('git_stage', { path: repo, unstage: true, paths: ['untracked.txt'] })
    contains(unstaged, 'unstaged: 1 path(s)', 'unstaging must work on a branch with no commits')
    strictEqual(git(repo, ['diff', '--cached', '--name-only']).trim(), '', 'the index must be empty after the unstage')
  })

  await test('a ref that resolves to a tree/blob is handled without crashing', async () => {
    const { repo } = makeWorkRepo('07-refs/tree')
    const commitTree = git(repo, ['rev-parse', 'HEAD^{tree}']).trim()
    // A tree is a valid object but not a commit: the tools may either explain the
    // problem or return an empty result, but they must never crash the host.
    for (const [tool, args, pattern] of [
      ['git_log', { path: repo, ref: commitTree }, /tree|commit|failed|no commits/i],
      ['git_show', { path: repo, ref: 'HEAD^{tree}' }, /tree|commit|failed|empty/i],
    ]) {
      const outcome = await (async () => {
        try {
          return { ok: true, text: await callTool(tool, args) }
        } catch (error) {
          return { ok: false, text: error.message }
        }
      })()
      check(typeof outcome.text === 'string', `${tool} on a tree sha must return text or an Error, not crash`)
      match(outcome.text, pattern, `${tool} on a tree sha must explain the situation`)
    }
    const abbreviated = await callTool('git_rev_parse', { path: repo, ref: commitTree.slice(0, 8) })
    contains(abbreviated, commitTree, 'git_rev_parse must resolve the abbreviated tree sha itself')
  })

  await test('git_repos stays responsive on a deep tree and clamps maxDepth', async () => {
    const root = mkdir(TMP_DIR, '07-deep/tree')
    const repo = makeRepo(path.join(root, 'level1', 'level2', 'level3', 'level4', 'level5', 'deep-repo'))
    void repo
    const startedAt = Date.now()
    const text = await callTool('git_repos', { root, maxDepth: 99 })
    check(Date.now() - startedAt < 15000, 'git_repos must stay fast on a deep tree')
    contains(text, 'repos under', 'git_repos must report its root')
    strictEqual(text.split('\n')[0].endsWith(': 1'), true, 'the deep repository must be found when maxDepth is clamped to 6')
  })

  await test('the robustness fixtures still hold the state their assertions assume', async () => {
    const work = makeWorkRepo('07-final/sanity')
    strictEqual(readFile(work.repo, 'README.md'), 'base readme\n', 'fixture content must be stable')
    strictEqual(git(work.repo, ['rev-list', '--count', 'HEAD']).trim(), '1', 'fixture must hold exactly one commit')
    excludes(git(work.repo, ['status', '--porcelain']), 'M ', 'fixture must start clean')
  })
}
