/**
 * Suite 03 — security red lines proven by contradiction.
 *
 * For every destructive variant the contract gates behind `confirm: true`,
 * the test records a full repository snapshot, calls the tool WITHOUT
 * confirmation, asserts that it throws an actionable error, and asserts that
 * the snapshot is identical afterwards. A guard that throws only AFTER touching
 * the repository therefore still fails these tests.
 *
 * Positive controls prove the same calls succeed once `confirm: true` is given,
 * so the suite cannot pass by simply refusing everything.
 *
 * @module test/suites/03-safety
 */
import path from 'node:path'

import {
  TMP_DIR,
  commitAll,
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
import { callTool, check, contains, excludes, match, rejects, strictEqual, test } from '../lib/harness.mjs'

/**
 * Build a repository with every kind of state a destructive tool could ruin.
 * @returns {{ repo: string, bare: string }}
 */
function buildSafetyRepo() {
  const root = mkdir(TMP_DIR, '03-safety')
  const repo = makeRepo(path.join(root, 'repo'))
  writeFile(repo, 'README.md', '# safety fixture\n')
  writeFile(repo, 'tracked.txt', 'tracked base\n')
  writeFile(repo, 'a.txt', 'a base\n')
  commitAll(repo, 'safety base commit')

  // A committed branch that is not merged into main (target for -D).
  git(repo, ['checkout', '-b', 'unmerged-branch'])
  writeFile(repo, 'branch-only.txt', 'branch only\n')
  commitAll(repo, 'unmerged branch work')
  git(repo, ['checkout', 'main'])

  // A second commit on main (target for amend / reset).
  writeFile(repo, 'README.md', '# safety fixture v2\n')
  commitAll(repo, 'safety second commit')

  // A local bare remote with the same history.
  const bare = mkdir(root, 'remote.git')
  git(bare, ['init', '--bare', '-b', 'main'])
  git(repo, ['remote', 'add', 'origin', bare])
  git(repo, ['push', '--set-upstream', 'origin', 'main'])

  // A stash entry.
  writeFile(repo, 'tracked.txt', 'content to stash\n')
  git(repo, ['stash', 'push', '-m', 'safety stash entry'])

  // A tag.
  git(repo, ['tag', 'v1.0'])

  // Dirty worktree + staged change, so a force checkout / hard reset has
  // something to lose.
  writeFile(repo, 'a.txt', 'staged edit\n')
  git(repo, ['add', 'a.txt'])
  writeFile(repo, 'README.md', '# dirty worktree edit\n')

  return { repo, bare }
}

/** Files whose content must survive every refused call. */
const PROTECTED_FILES = ['README.md', 'tracked.txt', 'a.txt', 'branch-only.txt']

/**
 * Assert one destructive call is refused and changes nothing.
 * @param {{ repo: string }} fixture Fixture with the repo.
 * @param {string} tool Tool name.
 * @param {object} args Arguments WITHOUT confirm.
 * @param {{ label: string, pattern?: RegExp }} options Description.
 * @returns {Promise<Error>} The refusal error.
 */
async function expectGuarded(fixture, tool, args, options) {
  const before = snapshotRepo(fixture.repo, PROTECTED_FILES)
  const error = await rejects(
    () => callTool(tool, args),
    options.pattern ?? /requires confirm: true/,
    `${options.label}: ${tool} must be refused without confirm: true`,
  )
  contains(error.message, tool, `${options.label}: the error must name the tool the model called`)
  contains(error.message, 'confirm: true', `${options.label}: the error must state the missing acknowledgement`)
  const after = snapshotRepo(fixture.repo, PROTECTED_FILES)
  const difference = snapshotDiff(before, after)
  strictEqual(difference, null, `${options.label}: a refused call must leave the repository untouched — ${difference ?? ''}`)
  return error
}

/** Suite entry point. */
export async function run() {
  const fixture = buildSafetyRepo()

  await test('fixture: the safety repository really owns every kind of state', async () => {
    strictEqual(git(fixture.repo, ['stash', 'list']).trim().split(/\r?\n/).length, 1, 'exactly one stash entry must exist')
    strictEqual(git(fixture.repo, ['tag', '-l']).trim(), 'v1.0', 'the v1.0 tag must exist')
    strictEqual(git(fixture.repo, ['remote']).trim(), 'origin', 'the origin remote must exist')
    strictEqual(git(fixture.repo, ['rev-list', '--count', 'HEAD']).trim(), '2', 'main must have two commits')
    contains(git(fixture.repo, ['status', '--porcelain']), 'M  a.txt', 'a staged change must exist')
    contains(git(fixture.repo, ['status', '--porcelain']), ' M README.md', 'an unstaged change must exist')
    strictEqual(tryGit(fixture.repo, ['show-ref', '--verify', 'refs/heads/unmerged-branch']).code, 0, 'the unmerged branch must exist')
  })

  await test('git_commit --amend without confirm rewrites nothing', async () => {
    await expectGuarded(fixture, 'git_commit', { path: fixture.repo, message: '应该被拒绝的 amend', amend: true }, { label: 'commit amend' })
    strictEqual(git(fixture.repo, ['log', '-1', '--format=%s']).trim(), 'safety second commit', 'the last commit subject must be unchanged')
  })

  await test('git_reset --hard without confirm discards nothing', async () => {
    await expectGuarded(fixture, 'git_reset', { path: fixture.repo, mode: 'hard' }, { label: 'reset hard' })
    strictEqual(readFile(fixture.repo, 'README.md'), '# dirty worktree edit\n', 'the dirty file must survive a refused hard reset')
    contains(git(fixture.repo, ['status', '--porcelain']), 'M  a.txt', 'the staged change must survive a refused hard reset')
  })

  await test('git_reset --hard with a non-boolean confirm is refused', async () => {
    await expectGuarded(fixture, 'git_reset', { path: fixture.repo, mode: 'hard', confirm: 'true' }, { label: 'reset hard (string confirm)' })
    await expectGuarded(fixture, 'git_reset', { path: fixture.repo, mode: 'hard', confirm: 1 }, { label: 'reset hard (numeric confirm)' })
  })

  await test('git_branch -D without confirm deletes nothing', async () => {
    await expectGuarded(
      fixture,
      'git_branch',
      { path: fixture.repo, action: 'delete', name: 'unmerged-branch', force: true },
      { label: 'branch delete -D' },
    )
    strictEqual(tryGit(fixture.repo, ['show-ref', '--verify', 'refs/heads/unmerged-branch']).code, 0, 'the unmerged branch must still exist')
  })

  await test('git_tag delete without confirm keeps the tag', async () => {
    await expectGuarded(fixture, 'git_tag', { path: fixture.repo, action: 'delete', name: 'v1.0' }, { label: 'tag delete' })
    strictEqual(git(fixture.repo, ['tag', '-l']).trim(), 'v1.0', 'the tag must still exist')
  })

  await test('git_tag move (force) without confirm keeps the old target', async () => {
    const before = git(fixture.repo, ['rev-parse', 'v1.0']).trim()
    await expectGuarded(
      fixture,
      'git_tag',
      { path: fixture.repo, action: 'create', name: 'v1.0', ref: 'HEAD~1', force: true },
      { label: 'tag force move' },
    )
    strictEqual(git(fixture.repo, ['rev-parse', 'v1.0']).trim(), before, 'the tag target must be unchanged')
  })

  await test('git_remote remove without confirm keeps .git/config intact', async () => {
    await expectGuarded(fixture, 'git_remote', { path: fixture.repo, action: 'remove', name: 'origin' }, { label: 'remote remove' })
    strictEqual(git(fixture.repo, ['remote']).trim(), 'origin', 'the remote must still be configured')
  })

  await test('git_stash drop without confirm keeps the entry', async () => {
    await expectGuarded(fixture, 'git_stash', { path: fixture.repo, action: 'drop', index: 0 }, { label: 'stash drop' })
    contains(git(fixture.repo, ['stash', 'list']), 'safety stash entry', 'the stash entry must still exist')
  })

  await test('git_checkout --force without confirm keeps the local edits and HEAD', async () => {
    const headBefore = headSha(fixture.repo)
    await expectGuarded(fixture, 'git_checkout', { path: fixture.repo, ref: 'unmerged-branch', force: true }, { label: 'checkout force' })
    strictEqual(headSha(fixture.repo), headBefore, 'HEAD must not move')
    strictEqual(git(fixture.repo, ['symbolic-ref', '--short', 'HEAD']).trim(), 'main', 'the checked-out branch must not change')
  })

  await test('git_sync push --force without confirm leaves the remote untouched', async () => {
    const remoteBefore = git(fixture.bare, ['rev-parse', 'main']).trim()
    await expectGuarded(fixture, 'git_sync', { path: fixture.repo, action: 'push', force: true }, { label: 'push --force-with-lease' })
    strictEqual(git(fixture.bare, ['rev-parse', 'main']).trim(), remoteBefore, 'the bare remote must not move')
  })

  await test('git_clone into a non-empty directory without confirm leaves it untouched', async () => {
    const target = path.join(TMP_DIR, '03-safety/non-empty-target')
    writeFile(target, 'keep.txt', 'keep\n')
    const source = path.join(TMP_DIR, '03-safety/source')
    mkdir(source)
    git(source, ['init', '-b', 'main'])
    writeFile(source, 's.txt', 's\n')
    commitAll(source, 'source commit')

    const error = await rejects(
      () => callTool('git_clone', { url: source, target }),
      /requires confirm: true/,
      'git_clone must refuse a non-empty target without confirm',
    )
    contains(error.message, 'git_clone', 'the error must name the tool')
    strictEqual(readFile(target, 'keep.txt'), 'keep\n', 'existing files must survive')
    check(tryGit(target, ['rev-parse', '--is-inside-work-tree']).code !== 0, 'no repository may be created in the target')
  })

  await test('non-destructive guards: git_stage unstage+all is refused without touching the index', async () => {
    const before = snapshotRepo(fixture.repo, PROTECTED_FILES)
    await rejects(
      () => callTool('git_stage', { path: fixture.repo, unstage: true, all: true }),
      /mutually exclusive/,
      'unstage + all must be rejected',
    )
    strictEqual(snapshotDiff(before, snapshotRepo(fixture.repo, PROTECTED_FILES)), null, 'the rejected call must leave the index untouched')
  })

  // ------------------------------------------------------- positive controls
  await test('positive control: the same calls succeed once confirm: true is passed', async () => {
    const work = makeRepo(path.join(TMP_DIR, '03-safety/positive'))
    writeFile(work, 'f.txt', 'base\n')
    commitAll(work, 'positive base')
    git(work, ['tag', 'v1'])
    git(work, ['checkout', '-b', 'side'])
    writeFile(work, 'side.txt', 'side\n')
    commitAll(work, 'side work')
    git(work, ['checkout', 'main'])
    writeFile(work, 'f.txt', 'dirty\n')

    const forceCheckout = await callTool('git_checkout', { path: work, ref: 'side', force: true, confirm: true })
    contains(forceCheckout, 'checked out side', 'force checkout with confirm must succeed')
    strictEqual(git(work, ['symbolic-ref', '--short', 'HEAD']).trim(), 'side', 'the branch must really switch')
    git(work, ['checkout', 'main'])

    const hardReset = await callTool('git_reset', { path: work, mode: 'hard', confirm: true })
    contains(hardReset, 'reset(hard)', 'hard reset with confirm must succeed')
    strictEqual(tryGit(work, ['status', '--porcelain']).stdout.trim(), '', 'the working tree must be clean after the hard reset')

    const forcedDelete = await callTool('git_branch', { path: work, action: 'delete', name: 'side', force: true, confirm: true })
    contains(forcedDelete, 'deleted branch side', 'forced branch deletion with confirm must succeed')
    check(tryGit(work, ['show-ref', '--verify', 'refs/heads/side']).code !== 0, 'the forced-deleted branch must be gone')

    const droppedTag = await callTool('git_tag', { path: work, action: 'delete', name: 'v1', confirm: true })
    contains(droppedTag, 'deleted tag v1', 'tag deletion with confirm must succeed')

    const amended = await callTool('git_commit', { path: work, message: 'confirmed amend', amend: true, confirm: true })
    contains(amended, 'amended', 'amend with confirm must succeed')

    const bare = mkdir(TMP_DIR, '03-safety/positive-remote.git')
    git(bare, ['init', '--bare', '-b', 'main'])
    await callTool('git_remote', { path: work, action: 'add', name: 'origin', url: bare })
    const removed = await callTool('git_remote', { path: work, action: 'remove', name: 'origin', confirm: true })
    contains(removed, 'removed remote origin', 'remote removal with confirm must succeed')

    writeFile(work, 'f.txt', 'to stash\n')
    await callTool('git_stash', { path: work, action: 'push', message: 'drop me' })
    const dropped = await callTool('git_stash', { path: work, action: 'drop', confirm: true })
    contains(dropped, 'dropped stash@{0}', 'stash drop with confirm must succeed')
    strictEqual(git(work, ['stash', 'list']).trim(), '', 'the stash list must be empty')
  })

  await test('positive control: force push with confirm rewrites the remote', async () => {
    const root = mkdir(TMP_DIR, '03-safety/force-push')
    const bare = mkdir(root, 'remote.git')
    git(bare, ['init', '--bare', '-b', 'main'])
    const repo = makeRepo(path.join(root, 'repo'))
    writeFile(repo, 'base.txt', 'base\n')
    commitAll(repo, 'base')
    git(repo, ['remote', 'add', 'origin', bare])
    git(repo, ['push', '--set-upstream', 'origin', 'main'])

    const other = path.join(root, 'other')
    git(root, ['clone', bare, other])
    writeFile(other, 'remote.txt', 'remote\n')
    const remoteHead = commitAll(other, 'remote advance')
    git(other, ['push', 'origin', 'main'])

    writeFile(repo, 'local.txt', 'local\n')
    const localHead = commitAll(repo, 'local advance')
    git(repo, ['fetch', 'origin'])

    const forced = await callTool('git_sync', { path: repo, action: 'push', force: true, confirm: true })
    match(forced, /^sync\(push\) origin: pushed [0-9a-f]+$/m, 'the forced push must report the pushed sha')
    strictEqual(git(bare, ['rev-parse', 'main']).trim(), localHead, 'the forced push must overwrite the remote head')
    check(remoteHead !== localHead, 'fixture sanity: the histories really diverged')
  })

  await test('safety repository is still intact after every refused and confirmed call', async () => {
    const snapshot = snapshotRepo(fixture.repo, PROTECTED_FILES)
    strictEqual(snapshotDiff(snapshot, snapshotRepo(fixture.repo, PROTECTED_FILES)), null, 'the safety fixture must be stable')
    strictEqual(git(fixture.repo, ['tag', '-l']).trim(), 'v1.0', 'the tag must have survived the whole suite')
    strictEqual(readFile(fixture.repo, 'a.txt'), 'staged edit\n', 'the staged edit must still be in the worktree')
  })
}
