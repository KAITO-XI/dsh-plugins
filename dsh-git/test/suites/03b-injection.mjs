/**
 * Suite 03b — argument-injection red lines (option smuggling).
 *
 * git does not accept `--` between a sub-command and its positional
 * ref/name arguments, so a value like `--force` or
 * `--upload-pack=calc.exe` passed as a ref, branch, tag, remote or clone URL
 * would be interpreted by git as an OPTION. That is how a `confirm: true`
 * guard could be bypassed (e.g. `git_checkout ref: "--force"`) or how an
 * arbitrary program could be executed (`--upload-pack`).
 *
 * This suite proves each attempt is rejected before any git process runs and
 * that the repository state is unchanged, then proves that values which are
 * legitimately allowed to start with `-` (commit/stash/merge messages via `-m`,
 * literal pathspecs after `--`) still work.
 *
 * @module test/suites/03b-injection
 */
import path from 'node:path'

import { TMP_DIR, commitAll, git, makeRepo, readFile, snapshotDiff, snapshotRepo, tryGit, writeFile } from '../lib/env.mjs'
import { makeWorkRepo } from '../lib/fixtures.mjs'
import { callTool, check, contains, match, rejects, strictEqual, test } from '../lib/harness.mjs'

/** Assertion pattern required by the Lead's hardening patch. */
const LEADING_DASH = /must not start with "-"/

/**
 * One rejected option-smuggling attempt per parameter position.
 * Every entry must be refused with LEADING_DASH and change no repository state.
 */
const INJECTION_CASES = [
  { tool: 'git_checkout', label: 'checkout ref "--force"', args: { ref: '--force' } },
  { tool: 'git_checkout', label: 'checkout create "--orphan"', args: { create: '--orphan' } },
  { tool: 'git_branch', label: 'branch delete name "-D"', args: { action: 'delete', name: '-D' } },
  { tool: 'git_branch', label: 'branch rename newName "--foo"', args: { action: 'rename', name: 'main', newName: '--foo' } },
  { tool: 'git_branch', label: 'branch set-upstream ref "--foo"', args: { action: 'set-upstream', ref: '--foo' } },
  { tool: 'git_tag', label: 'tag create name "-a"', args: { action: 'create', name: '-a' } },
  { tool: 'git_tag', label: 'tag list pattern "--format=…"', args: { action: 'list', pattern: '--format=%(refname)' } },
  { tool: 'git_tag', label: 'tag delete name "-d" (with confirm)', args: { action: 'delete', name: '-d', confirm: true } },
  { tool: 'git_merge', label: 'merge ref "--no-commit"', args: { action: 'start', ref: '--no-commit' } },
  { tool: 'git_reset', label: 'reset ref "--hard"', args: { mode: 'soft', ref: '--hard' } },
  { tool: 'git_sync', label: 'sync remote "--upload-pack=…"', args: { action: 'fetch', remote: '--upload-pack=calc.exe' } },
  { tool: 'git_sync', label: 'sync branch "--upload-pack=…"', args: { action: 'push', branch: '--upload-pack=calc.exe' } },
  { tool: 'git_remote', label: 'remote add name "--foo"', args: { action: 'add', name: '--foo', url: 'https://example.invalid/x.git' } },
  { tool: 'git_remote', label: 'remote add url "--upload-pack=…"', args: { action: 'add', name: 'origin2', url: '--upload-pack=calc.exe' } },
  { tool: 'git_remote', label: 'remote set-url url "--upload-pack=…"', args: { action: 'set-url', name: 'origin', url: '--upload-pack=calc.exe' } },
  { tool: 'git_clone', label: 'clone url "--upload-pack=…"', args: { url: '--upload-pack=calc.exe', target: '' } },
]

/** One rejected option-smuggling attempt per read-only parameter position. */
const READ_INJECTION_CASES = [
  { tool: 'git_show', label: 'show ref "--force"', args: { ref: '--force' } },
  { tool: 'git_log', label: 'log ref "--exec=calc"', args: { ref: '--exec=calc' } },
  { tool: 'git_diff', label: 'diff ref "--force"', args: { ref: '--force' } },
  { tool: 'git_diff', label: 'diff base "--output=x"', args: { base: '--output=x', mode: 'range' } },
  { tool: 'git_rev_parse', label: 'rev-parse ref "--hard"', args: { ref: '--hard' } },
  { tool: 'git_blame', label: 'blame ref "--reverse"', args: { file: 'tracked.txt', ref: '--reverse' } },
]

/** Suite entry point. */
export async function run() {
  const fixture = makeWorkRepo('03b-injection/base')
  git(fixture.repo, ['tag', 'v1.0'])
  const cloneTarget = path.join(TMP_DIR, '03b-injection/clone-target')

  await test('fixture: injection fixture owns the state the assertions inspect', async () => {
    strictEqual(git(fixture.repo, ['tag', '-l']).trim(), 'v1.0', 'the v1.0 tag must exist')
    strictEqual(tryGit(fixture.repo, ['show-ref', '--verify', 'refs/heads/main']).code, 0, 'main must exist')
  })

  await test('16 option-smuggling attempts are rejected and change nothing', async () => {
    for (const injection of INJECTION_CASES) {
      const args = { path: fixture.repo, ...injection.args }
      if (injection.tool === 'git_clone') args.target = cloneTarget
      const before = snapshotRepo(fixture.repo, ['tracked.txt', 'README.md'])
      const error = await rejects(() => callTool(injection.tool, args), LEADING_DASH, `${injection.label} must be rejected`)
      const difference = snapshotDiff(before, snapshotRepo(fixture.repo, ['tracked.txt', 'README.md']))
      strictEqual(difference, null, `${injection.label}: the rejected call must not change state — ${difference ?? ''}`)
      contains(error.message, 'option', `${injection.label}: the error must explain that git would treat it as an option`)
    }
    check(!tryGit(fixture.repo, ['rev-parse', '--is-inside-work-tree']).stdout.includes('false'), 'fixture sanity: the repository is still a work tree')
    strictEqual(tryGit(cloneTarget, ['rev-parse', '--is-inside-work-tree']).code !== 0, true, 'the clone injection must not create a repository')
  })

  await test('read-only tools reject a leading-dash ref as well', async () => {
    for (const injection of READ_INJECTION_CASES) {
      await rejects(
        () => callTool(injection.tool, { path: fixture.repo, ...injection.args }),
        LEADING_DASH,
        `${injection.label} must be rejected`,
      )
    }
  })

  await test('regression: leading-dash commit messages still work (delivered through -m)', async () => {
    writeFile(fixture.repo, 'msg.txt', 'message test\n')
    git(fixture.repo, ['add', '-A'])
    const committed = await callTool('git_commit', { path: fixture.repo, message: '--xxx 中文提交' })
    match(committed, /^committed [0-9a-f]{7,} --xxx 中文提交$/m, 'a message starting with -- must be committed verbatim')
    strictEqual(git(fixture.repo, ['log', '-1', '--format=%s']).trim(), '--xxx 中文提交', 'git must store the leading-dash subject')
  })

  await test('regression: leading-dash stash messages still work', async () => {
    writeFile(fixture.repo, 'tracked.txt', 'stash me\n')
    const pushed = await callTool('git_stash', { path: fixture.repo, action: 'push', message: '-- 中文说明' })
    contains(pushed, 'stashes: 1', 'the stash must be created')
    strictEqual(git(fixture.repo, ['stash', 'list', '--format=%gs']).trim(), 'On main: -- 中文说明', 'the leading-dash stash message must be stored verbatim')
    await callTool('git_stash', { path: fixture.repo, action: 'pop' })
  })

  await test('regression: leading-dash merge messages still work', async () => {
    const work = makeWorkRepo('03b-injection/merge-msg')
    git(work.repo, ['checkout', '-b', 'side'])
    writeFile(work.repo, 'side.txt', 'side\n')
    commitAll(work.repo, 'side commit')
    git(work.repo, ['checkout', 'main'])
    const merged = await callTool('git_merge', { path: work.repo, action: 'start', ref: 'side', noFf: true, message: '-- 合并说明' })
    contains(merged, 'merge side: clean', 'the merge must succeed')
    strictEqual(git(work.repo, ['log', '-1', '--format=%s']).trim(), '-- 合并说明', 'the leading-dash merge message must be used verbatim')
  })

  await test('regression: literal pathspecs starting with a dash still stage', async () => {
    const work = makeWorkRepo('03b-injection/dash-path')
    writeFile(work.repo, '--weird.txt', 'weird literal name\n')
    const staged = await callTool('git_stage', { path: work.repo, paths: ['--weird.txt'] })
    contains(staged, '+ --weird.txt', 'a literal dash-named file must be staged')
    strictEqual(git(work.repo, ['diff', '--cached', '--name-only']).trim(), '--weird.txt', 'the index must contain the literal dash-named path')
    const unstaged = await callTool('git_stage', { path: work.repo, unstage: true, paths: ['--weird.txt'] })
    contains(unstaged, '- --weird.txt', 'the literal dash-named path must be unstageable')
  })

  await test('regression: annotated tag with a leading-dash message still works', async () => {
    const work = makeWorkRepo('03b-injection/tag-msg')
    const created = await callTool('git_tag', { path: work.repo, action: 'create', name: 'v9.9', message: '-- 注解说明' })
    contains(created, 'created annotated tag v9.9', 'the annotated tag must be created')
    strictEqual(git(work.repo, ['cat-file', '-t', 'v9.9']).trim(), 'tag', 'v9.9 must be an annotated tag object')
    strictEqual(git(work.repo, ['tag', '-l', '--format=%(contents:subject)', 'v9.9']).trim(), '-- 注解说明', 'the leading-dash tag message must be stored verbatim')
    const deleted = await callTool('git_tag', { path: work.repo, action: 'delete', name: 'v9.9', confirm: true })
    contains(deleted, 'deleted tag v9.9', 'the normal deletion must still work after the guard patch')
  })

  await test('regression: ordinary remote URLs and branches still pass the guard', async () => {
    const work = makeWorkRepo('03b-injection/remote-url')
    const added = await callTool('git_remote', { path: work.repo, action: 'add', name: 'origin', url: 'https://example.invalid/team/repo.git' })
    contains(added, 'added remote origin', 'a normal URL must still be accepted')
    const branch = await callTool('git_branch', { path: work.repo, action: 'create', name: 'topic/normal' })
    contains(branch, 'created branch topic/normal', 'a normal branch name must still be accepted')
    const checkedOut = await callTool('git_checkout', { path: work.repo, ref: 'topic/normal' })
    contains(checkedOut, 'checked out topic/normal', 'a normal ref must still be accepted')
    strictEqual(readFile(work.repo, 'tracked.txt'), 'tracked base\n', 'the fixture content must be intact')
  })
}
