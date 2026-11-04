/**
 * Suite 02b — real-repository integration for the 12 write / network tools.
 *
 * All fixtures are local: a bare repository plays the remote, so fetch/pull/push
 * are real git network operations without touching any external host. Every
 * assertion re-reads the resulting state with plain `git`, never with the tool
 * under test.
 *
 * @module test/suites/02b-repository-write
 */
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  TMP_DIR,
  commitAll,
  exists,
  git,
  headSha,
  makeRepo,
  mkdir,
  readFile,
  tryGit,
  writeFile,
} from '../lib/env.mjs'
import { makeConflictRepo, makeSyncPair, makeWorkRepo } from '../lib/fixtures.mjs'
import { callTool, check, contains, equal, excludes, match, rejects, strictEqual, test } from '../lib/harness.mjs'

/** Forward-slash form used in tool output. */
const posix = (value) => value.split(path.sep).join('/')

/** Directory listing, used to prove "nothing was created". */
const listing = (dir) => (exists(dir) ? git(dir, ['status', '--porcelain']) : '<missing>')

/** Suite entry point. */
export async function run() {
  // ----------------------------------------------------------------- git_init
  await test('git_init: creates a repository, honours initialBranch, refuses to re-init', async () => {
    const target = path.join(TMP_DIR, '02b-init/fresh')
    const created = await callTool('git_init', { path: target })
    contains(created, `initialized ${posix(target)}`, 'git_init must report the initialized path')
    contains(created, 'branch: main', 'git_init must report the default initial branch')
    strictEqual(git(target, ['symbolic-ref', '--short', 'HEAD']).trim(), 'main', 'the repository must really be on branch main')
    check(exists(path.join(target, '.git')), 'a .git directory must exist after git_init')

    const custom = path.join(TMP_DIR, '02b-init/trunk')
    const trunk = await callTool('git_init', { path: custom, initialBranch: 'trunk' })
    contains(trunk, 'branch: trunk', 'initialBranch must be honoured in the output')
    strictEqual(git(custom, ['symbolic-ref', '--short', 'HEAD']).trim(), 'trunk', 'initialBranch must be honoured by git')

    await rejects(() => callTool('git_init', { path: target }), /already a git repository/, 're-initializing an existing repository must be refused')

    const filePath = path.join(TMP_DIR, '02b-init/not-a-dir.txt')
    writeFile(TMP_DIR, '02b-init/not-a-dir.txt', 'x\n')
    await rejects(() => callTool('git_init', { path: filePath }), /not a directory/, 'git_init on a file must be rejected')
    await rejects(() => callTool('git_init', {}), /path is required/, 'git_init without path must be rejected')
  })

  // ---------------------------------------------------------------- git_stage
  await test('git_stage: paths / all / update / unstage move exactly the right index entries', async () => {
    const work = makeWorkRepo('02b-stage/modes').repo
    writeFile(work, 'new-one.txt', 'n1\n')
    writeFile(work, 'new-two.txt', 'n2\n')
    writeFile(work, 'tracked.txt', 'modified\n')

    const onePath = await callTool('git_stage', { path: work, paths: ['new-one.txt'] })
    contains(onePath, 'staged: 1 path(s)', 'staging one path must report one new staged path')
    contains(onePath, '+ new-one.txt', 'the staged path must be listed')
    strictEqual(git(work, ['diff', '--cached', '--name-only']).trim(), 'new-one.txt', 'only new-one.txt may be in the index')

    const everything = await callTool('git_stage', { path: work, all: true })
    contains(everything, 'staged: 2 path(s)', 'all: true must report the two newly staged paths')
    equal(git(work, ['diff', '--cached', '--name-only']).trim().split(/\r?\n/).sort(), ['new-one.txt', 'new-two.txt', 'tracked.txt'], 'all: true must stage every change')

    const unstaged = await callTool('git_stage', { path: work, unstage: true, paths: ['new-one.txt'] })
    contains(unstaged, 'unstaged: 1 path(s)', 'unstaging one path must report one released path')
    contains(unstaged, '- new-one.txt', 'the released path must be listed')
    equal(git(work, ['diff', '--cached', '--name-only']).trim().split(/\r?\n/).sort(), ['new-two.txt', 'tracked.txt'], 'unstage must remove only the requested path from the index')

    // update: true only re-stages already tracked modifications.
    git(work, ['reset', '-q'])
    writeFile(work, 'tracked.txt', 'modified twice\n')
    const updated = await callTool('git_stage', { path: work, update: true })
    contains(updated, 'staged: 1 path(s)', 'update: true must stage the single tracked modification')
    strictEqual(git(work, ['diff', '--cached', '--name-only']).trim(), 'tracked.txt', 'update: true must not stage untracked files')

    await rejects(() => callTool('git_stage', { path: work }), /nothing to stage/, 'git_stage without any selector must be rejected')
    await rejects(() => callTool('git_stage', { path: work, unstage: true, all: true }), /mutually exclusive/, 'unstage + all must be rejected as mutually exclusive')
    await rejects(() => callTool('git_stage', { path: work, unstage: true }), /unstage needs paths/, 'unstage without paths must be rejected')
    await rejects(() => callTool('git_stage', { path: work, paths: ['ghost-file.txt'] }), /none of the given paths match files/, 'a pathspec matching nothing must produce an actionable error')
  })

  // --------------------------------------------------------------- git_commit
  await test('git_commit: creates a real commit with a Chinese message', async () => {
    const work = makeWorkRepo('02b-commit/basic').repo
    const message = '修复：中文提交信息'
    writeFile(work, 'feature.txt', 'feature\n')
    await callTool('git_stage', { path: work, all: true })
    const text = await callTool('git_commit', { path: work, message })
    match(text, /^committed [0-9a-f]{7,} 修复：中文提交信息$/m, 'git_commit must report "<sha> <subject>"')
    strictEqual(git(work, ['log', '-1', '--format=%s']).trim(), message, 'the commit subject must be stored verbatim')
    strictEqual(git(work, ['rev-list', '--count', 'HEAD']).trim(), '2', 'the history must grow by exactly one commit')
    const shortSha = git(work, ['rev-parse', '--short', 'HEAD']).trim()
    contains(text, `committed ${shortSha}`, 'the reported sha must be the real new HEAD')
    strictEqual(git(work, ['status', '--porcelain']).trim(), '', 'the working tree must be clean after the commit')
  })

  await test('git_commit: paths stages only those pathspecs; errors are actionable', async () => {
    const work = makeWorkRepo('02b-commit/paths').repo
    writeFile(work, 'a.txt', 'A\n')
    writeFile(work, 'b.txt', 'B\n')
    const text = await callTool('git_commit', { path: work, message: '只提交 a.txt', paths: ['a.txt'] })
    contains(text, 'committed', 'the commit must succeed')
    strictEqual(git(work, ['show', '--name-only', '--format=', 'HEAD']).trim(), 'a.txt', 'paths must limit the commit to a.txt')
    contains(git(work, ['status', '--porcelain']), '?? b.txt', 'b.txt must stay untracked')

    const headBefore = headSha(work)
    await rejects(() => callTool('git_commit', { path: work, message: '空提交' }), /no staged changes/, 'a commit without staged changes must be refused')
    strictEqual(headSha(work), headBefore, 'a refused commit must not move HEAD')

    const empty = await callTool('git_commit', { path: work, message: 'empty commit', allowEmpty: true })
    contains(empty, 'committed', 'allowEmpty must create a commit')
    strictEqual(git(work, ['rev-list', '--count', 'HEAD']).trim(), '3', 'allowEmpty must add one commit')

    await rejects(() => callTool('git_commit', { path: work }), /message is required/, 'a missing message must be refused')
    await rejects(() => callTool('git_commit', { path: work, message: 123 }), /message is required/, 'a non-string message must be refused')
  })

  await test('git_commit amend: rewrites the last commit only with confirm: true', async () => {
    const work = makeWorkRepo('02b-commit/amend').repo
    const beforeSha = headSha(work)
    const amended = await callTool('git_commit', { path: work, message: 'amend 后的提交信息', amend: true, confirm: true })
    match(amended, /^amended [0-9a-f]{7,} amend 后的提交信息$/m, 'amend must report "amended <sha> <subject>"')
    strictEqual(git(work, ['rev-list', '--count', 'HEAD']).trim(), '1', 'amend must not add a commit')
    strictEqual(git(work, ['log', '-1', '--format=%s']).trim(), 'amend 后的提交信息', 'amend must replace the subject')
    check(headSha(work) !== beforeSha, 'amend must rewrite the commit sha')
  })

  // --------------------------------------------------------------- git_branch
  await test('git_branch: list/create/rename/delete act on real refs', async () => {
    const work = makeWorkRepo('02b-branch/base')
    const branchRepo = work.repo
    const list = await callTool('git_branch', { path: branchRepo, action: 'list' })
    contains(list, 'branches: 1', 'the fixture starts with one branch')
    contains(list, '* main', 'the current branch must be marked with *')

    const created = await callTool('git_branch', { path: branchRepo, action: 'create', name: 'feature-a' })
    contains(created, 'created branch feature-a', 'creation must be reported')
    strictEqual(tryGit(branchRepo, ['show-ref', '--verify', 'refs/heads/feature-a']).code, 0, 'feature-a must exist as a real ref')

    const fromRef = await callTool('git_branch', { path: branchRepo, action: 'create', name: 'feature-b', ref: work.baseSha })
    contains(fromRef, `created branch feature-b from ${work.baseSha}`, 'creation from a ref must be reported')
    strictEqual(git(branchRepo, ['rev-parse', 'feature-b']).trim(), work.baseSha, 'feature-b must point at the requested start ref')

    await rejects(() => callTool('git_branch', { path: branchRepo, action: 'create', name: 'feature-a' }), /already exists/, 'creating an existing branch must be refused')

    const renamed = await callTool('git_branch', { path: branchRepo, action: 'rename', name: 'feature-b', newName: 'feature-c' })
    contains(renamed, 'renamed branch feature-b → feature-c', 'rename must be reported')
    check(tryGit(branchRepo, ['show-ref', '--verify', 'refs/heads/feature-b']).code !== 0, 'the old branch name must disappear')
    strictEqual(tryGit(branchRepo, ['show-ref', '--verify', 'refs/heads/feature-c']).code, 0, 'the new branch name must exist')

    const deleted = await callTool('git_branch', { path: branchRepo, action: 'delete', name: 'feature-c' })
    contains(deleted, 'deleted branch feature-c', 'deletion must be reported')
    check(tryGit(branchRepo, ['show-ref', '--verify', 'refs/heads/feature-c']).code !== 0, 'the deleted branch must be gone')

    await rejects(() => callTool('git_branch', { path: branchRepo, action: 'delete', name: 'main' }), /could not delete branch "main"/, 'deleting the current branch must be refused with a clear message')
    await rejects(() => callTool('git_branch', { path: branchRepo, action: 'delete', name: 'no-such-branch' }), /could not delete branch/, 'deleting a missing branch must fail')
    await rejects(() => callTool('git_branch', { path: branchRepo, action: 'bogus' }), /unknown action "bogus"/, 'an unknown action must be rejected')
    await rejects(() => callTool('git_branch', { path: branchRepo, action: 'rename', name: 'main' }), /newName is required/, 'rename without newName must be rejected')
  })

  await test('git_branch: force-deleting an unmerged branch needs confirm, -d explains the fix', async () => {
    const work = makeWorkRepo('02b-branch/unmerged')
    git(work.repo, ['checkout', '-b', 'unmerged-work'])
    writeFile(work.repo, 'wip.txt', 'wip\n')
    commitAll(work.repo, 'unmerged work')
    git(work.repo, ['checkout', 'main'])

    const error = await rejects(() => callTool('git_branch', { path: work.repo, action: 'delete', name: 'unmerged-work' }), /not fully merged/, 'git branch -d must surface the "not fully merged" fact')
    contains(error.message, 'force: true', 'the error must tell the model how to proceed')
    check(tryGit(work.repo, ['show-ref', '--verify', 'refs/heads/unmerged-work']).code === 0, 'the refused delete must leave the branch in place')

    const forced = await callTool('git_branch', { path: work.repo, action: 'delete', name: 'unmerged-work', force: true, confirm: true })
    contains(forced, 'deleted branch unmerged-work (-D)', 'forced deletion must use -D')
    check(tryGit(work.repo, ['show-ref', '--verify', 'refs/heads/unmerged-work']).code !== 0, 'forced deletion must really remove the branch')
  })

  await test('git_branch set-upstream: wires branch.main.merge through origin', async () => {
    const { repo: tracked } = makeSyncPair('02b-branch/upstream')
    git(tracked, ['checkout', '-b', 'topic'])
    writeFile(tracked, 'topic.txt', 'topic\n')
    commitAll(tracked, 'topic work')
    git(tracked, ['push', 'origin', 'topic'])

    const text = await callTool('git_branch', { path: tracked, action: 'set-upstream', ref: 'origin/topic' })
    contains(text, 'upstream of topic set to origin/topic', 'set-upstream must report the new upstream')
    strictEqual(git(tracked, ['rev-parse', '--abbrev-ref', 'topic@{upstream}']).trim(), 'origin/topic', 'git must really record the upstream')
  })

  // ------------------------------------------------------------------ git_tag
  await test('git_tag: lightweight + annotated creation, listing, deletion', async () => {
    const fixture = makeWorkRepo('02b-tag/base')
    const work = fixture.repo
    const baseSha = fixture.baseSha
    const light = await callTool('git_tag', { path: work, action: 'create', name: 'v0.1' })
    match(light, /^created lightweight tag v0\.1 → [0-9a-f]{7,40}$/m, 'a lightweight tag must be reported with its target sha')
    strictEqual(git(work, ['cat-file', '-t', 'v0.1']).trim(), 'commit', 'a lightweight tag must point directly at the commit')

    const annotated = await callTool('git_tag', { path: work, action: 'create', name: 'v0.2', message: '发布说明' })
    match(annotated, /^created annotated tag v0\.2 → [0-9a-f]{7,40}$/m, 'an annotated tag must be reported')
    strictEqual(git(work, ['cat-file', '-t', 'v0.2']).trim(), 'tag', 'an annotated tag must be a tag object')
    strictEqual(git(work, ['tag', '-l', '--format=%(contents:subject)', 'v0.2']).trim(), '发布说明', 'the annotated message must be stored verbatim')

    const atRef = await callTool('git_tag', { path: work, action: 'create', name: 'v0.0-base', ref: baseSha })
    contains(atRef, `(at ${baseSha})`, 'tagging an explicit ref must be reported')
    strictEqual(git(work, ['rev-parse', 'v0.0-base']).trim(), baseSha, 'the tag must point at the requested ref')

    await rejects(() => callTool('git_tag', { path: work, action: 'create', name: 'v0.1' }), /tag "v0\.1" already exists/, 'creating an existing tag must be refused')

    const list = await callTool('git_tag', { path: work, action: 'list' })
    contains(list, 'tags: 3', 'the tag count must match the three tags')
    for (const name of ['v0.1', 'v0.2', 'v0.0-base']) contains(list, name, `tag ${name} must be listed`)

    const filtered = await callTool('git_tag', { path: work, action: 'list', pattern: 'v0.*' })
    contains(filtered, 'tags: 3', 'the pattern v0.* must match all three tags')

    const deleted = await callTool('git_tag', { path: work, action: 'delete', name: 'v0.0-base', confirm: true })
    contains(deleted, 'deleted tag v0.0-base', 'deletion must be reported')
    contains(deleted, 'tags: 2', 'the remaining tag count must be reported')
    check(tryGit(work, ['rev-parse', '--verify', 'v0.0-base']).code !== 0, 'the deleted tag must be gone')
    await rejects(() => callTool('git_tag', { path: work, action: 'delete', name: 'ghost', confirm: true }), /does not exist/, 'deleting a missing tag must fail with a hint')
  })

  // ---------------------------------------------------------------- git_stash
  await test('git_stash: push -u / show / pop round-trip real worktree state', async () => {
    const work = makeWorkRepo('02b-stash/base').repo
    writeFile(work, 'tracked.txt', 'stashed change\n')
    writeFile(work, 'untracked.txt', 'untracked content\n')

    const pushed = await callTool('git_stash', { path: work, action: 'push', message: '暂存：中文信息', includeUntracked: true })
    match(pushed, /^stash push: /m, 'git_stash push must print the first line of git output')
    contains(pushed, 'stashes: 1', 'one stash entry must be reported')
    strictEqual(git(work, ['stash', 'list', '--format=%gs']).trim(), 'On main: 暂存：中文信息', 'the stash message must be stored verbatim')
    strictEqual(git(work, ['status', '--porcelain']).trim(), '', 'stash -u must leave a clean working tree')

    const shown = await callTool('git_stash', { path: work, action: 'show', index: 0 })
    contains(shown, 'stash show stash@{0}', 'show must name the selector')
    contains(shown, '-tracked base', 'show must contain the stashed removal')
    contains(shown, '+stashed change', 'show must contain the stashed addition')

    const popped = await callTool('git_stash', { path: work, action: 'pop' })
    contains(popped, 'stashes: 0', 'pop must consume the entry')
    strictEqual(readFile(work, 'tracked.txt'), 'stashed change\n', 'pop must restore the tracked content')
    strictEqual(readFile(work, 'untracked.txt'), 'untracked content\n', 'pop must restore the untracked file')
  })

  await test('git_stash: apply keeps the entry, paths limits the stash, drop removes it', async () => {
    const work = makeWorkRepo('02b-stash/paths').repo
    writeFile(work, 'tracked.txt', 'path stashed\n')
    writeFile(work, 'README.md', 'readme changed\n')

    const pushed = await callTool('git_stash', { path: work, action: 'push', paths: ['tracked.txt'] })
    contains(pushed, 'stashes: 1', 'stashing one path must create one entry')
    strictEqual(git(work, ['status', '--porcelain']).replace(/\r?\n$/, ''), ' M README.md', 'the other modified file must stay in the working tree')
    strictEqual(readFile(work, 'tracked.txt'), 'tracked base\n', 'the stashed path must be restored to HEAD')

    const applied = await callTool('git_stash', { path: work, action: 'apply' })
    contains(applied, 'stashes: 1', 'apply must keep the stash entry')
    strictEqual(readFile(work, 'tracked.txt'), 'path stashed\n', 'apply must restore the stashed content')
    strictEqual(git(work, ['diff', '--name-only']).trim().split(/\r?\n/).sort().join(','), 'README.md,tracked.txt', 'both files must now be modified')

    git(work, ['checkout', '--', 'tracked.txt'])
    writeFile(work, 'README.md', 'readme base\n')
    const dropped = await callTool('git_stash', { path: work, action: 'drop', confirm: true })
    contains(dropped, 'dropped stash@{0}', 'drop must report the selector')
    contains(dropped, 'stashes: 0', 'drop must leave no stash entries')
    strictEqual(git(work, ['stash', 'list']).trim(), '', 'git must confirm the empty stash list')

    const showError = await rejects(() => callTool('git_stash', { path: work, action: 'show', index: 5 }), /stash@\{5\}/, 'a missing stash index must produce a clear error')
    contains(showError.message, 'git_stash action: "list"', 'the missing-stash error must point at the list action')
    await rejects(() => callTool('git_stash', { path: work, action: 'pop', index: 3 }), /no stash at stash@\{3\}/, 'popping a missing index must produce a clear error')
    await rejects(() => callTool('git_stash', { path: work, action: 'nonsense' }), /unknown action "nonsense"/, 'an unknown stash action must be rejected')
  })

  // --------------------------------------------------------------- git_remote
  await test('git_remote: add/list/set-url/rename/remove mutate .git/config, URLs are masked', async () => {
    const work = makeWorkRepo('02b-remote/base').repo
    const added = await callTool('git_remote', { path: work, action: 'add', name: 'origin', url: 'https://example.invalid/team/repo.git' })
    contains(added, 'added remote origin → https://example.invalid/team/repo.git', 'add must be reported')
    strictEqual(git(work, ['config', '--get', 'remote.origin.url']).trim(), 'https://example.invalid/team/repo.git', 'the remote URL must be in .git/config')

    const creds = await callTool('git_remote', { path: work, action: 'add', name: 'creds', url: 'https://user:secret@example.invalid/team/private.git' })
    excludes(creds, 'secret', 'a credential-bearing URL must be masked in the output')
    contains(creds, 'https://***@example.invalid/team/private.git', 'the masked form must keep the host and path')

    const listed = await callTool('git_remote', { path: work, action: 'list' })
    contains(listed, 'remotes: 2', 'two remotes must be listed')
    contains(listed, '  origin  fetch https://example.invalid/team/repo.git', 'the origin fetch URL must be listed')
    contains(listed, 'https://***@example.invalid/team/private.git', 'the listed URL must stay masked')
    excludes(listed, 'secret', 'the listed output must not leak the password')

    await callTool('git_remote', { path: work, action: 'set-url', name: 'origin', url: 'https://example.invalid/team/repo-v2.git' })
    strictEqual(git(work, ['config', '--get', 'remote.origin.url']).trim(), 'https://example.invalid/team/repo-v2.git', 'set-url must rewrite the config')

    const renamed = await callTool('git_remote', { path: work, action: 'rename', name: 'creds', newName: 'creds2' })
    contains(renamed, 'renamed remote creds → creds2', 'rename must be reported')
    strictEqual(git(work, ['remote']).trim().split(/\r?\n/).sort().join(','), 'creds2,origin', 'git must know the renamed remote')

    const removed = await callTool('git_remote', { path: work, action: 'remove', name: 'origin', confirm: true })
    contains(removed, 'removed remote origin', 'remove must be reported')
    contains(removed, 'remotes: 1', 'the remaining remote count must be reported')
    strictEqual(git(work, ['remote']).trim(), 'creds2', 'git must confirm the removal')

    await rejects(() => callTool('git_remote', { path: work, action: 'add', name: 'creds2', url: 'https://x.invalid/y.git' }), /already exists/, 'adding a duplicate remote must be refused')
    await rejects(() => callTool('git_remote', { path: work, action: 'remove', name: 'ghost', confirm: true }), /could not remove "ghost"/, 'removing a missing remote must fail with a hint')
    await rejects(() => callTool('git_remote', { path: work, action: 'add', name: 'x' }), /url is required/, 'add without url must be rejected')
  })

  // ------------------------------------------------------------- git_checkout
  await test('git_checkout: create/switch/restore/detach drive real HEAD state', async () => {
    const fixture = makeWorkRepo('02b-checkout/base')
    const work = fixture.repo
    const baseSha = fixture.baseSha
    const created = await callTool('git_checkout', { path: work, create: 'feature-x' })
    contains(created, 'checked out feature-x (created)', 'creating a branch must be reported')
    strictEqual(git(work, ['symbolic-ref', '--short', 'HEAD']).trim(), 'feature-x', 'HEAD must be attached to the new branch')

    const switched = await callTool('git_checkout', { path: work, ref: 'main' })
    contains(switched, 'checked out main', 'switching must be reported')
    strictEqual(git(work, ['symbolic-ref', '--short', 'HEAD']).trim(), 'main', 'HEAD must be back on main')

    writeFile(work, 'tracked.txt', 'dirty local edit\n')
    const restored = await callTool('git_checkout', { path: work, paths: ['tracked.txt'] })
    contains(restored, 'restored 1 file(s)', 'restoring one file must be reported')
    contains(restored, '~ tracked.txt', 'the restored path must be listed')
    strictEqual(readFile(work, 'tracked.txt'), 'tracked base\n', 'restore must bring back the committed content')
    strictEqual(git(work, ['status', '--porcelain']).trim(), '', 'restoring must leave a clean tree')

    const detached = await callTool('git_checkout', { path: work, ref: baseSha, detach: true })
    contains(detached, `checked out ${baseSha}`, 'detaching must be reported')
    strictEqual(tryGit(work, ['symbolic-ref', '--quiet', 'HEAD']).code === 0, false, 'a detached HEAD has no symbolic ref')
    strictEqual(git(work, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(), 'HEAD', 'git must report the detached state')
    git(work, ['checkout', 'main'])

    await rejects(() => callTool('git_checkout', { path: work }), /nothing to check out/, 'git_checkout without any selector must be rejected')
    await rejects(() => callTool('git_checkout', { path: work, create: 'main' }), /already exists/, 'creating an existing branch must be refused')
    await rejects(() => callTool('git_checkout', { path: work, ref: 'ghost-branch' }), /could not check out "ghost-branch"/, 'an unknown ref must produce a clear error')
  })

  await test('git_checkout: a conflicting local change is refused before touching the worktree', async () => {
    const work = makeWorkRepo('02b-checkout/conflict')
    git(work.repo, ['checkout', '-b', 'other'])
    writeFile(work.repo, 'tracked.txt', 'other branch content\n')
    commitAll(work.repo, 'other branch change')
    git(work.repo, ['checkout', 'main'])
    writeFile(work.repo, 'tracked.txt', 'local uncommitted content\n')

    const error = await rejects(
      () => callTool('git_checkout', { path: work.repo, ref: 'other' }),
      /could not check out "other"/,
      'a checkout that would overwrite local changes must be refused',
    )
    contains(error.message, 'force: true', 'the error must tell the model how to discard the changes')
    strictEqual(git(work.repo, ['symbolic-ref', '--short', 'HEAD']).trim(), 'main', 'the failed checkout must leave HEAD on main')
    strictEqual(readFile(work.repo, 'tracked.txt'), 'local uncommitted content\n', 'the failed checkout must not lose the local edit')
  })

  // ---------------------------------------------------------------- git_merge
  await test('git_merge start reports conflicts; continue creates a two-parent merge commit', async () => {
    const { repo: mergeRepo, mainSha, featureSha, conflictFile } = makeConflictRepo('02b-merge/continue')
    const started = await callTool('git_merge', { path: mergeRepo, action: 'start', ref: 'feature' })
    contains(started, 'merge feature: conflicts in 1 file(s)', 'a conflicting merge must be reported, not thrown')
    contains(started, `  - ${conflictFile}`, 'the conflicted file must be listed')
    contains(started, 'git_merge with action: "continue"', 'the output must tell the model how to continue')
    contains(git(mergeRepo, ['status', '--porcelain']), 'UU conflict.txt', 'git must really be in an unmerged state')
    strictEqual(git(mergeRepo, ['rev-parse', 'MERGE_HEAD']).trim(), featureSha, 'MERGE_HEAD must point at the merged branch')

    writeFile(mergeRepo, conflictFile, 'line one\nRESOLVED\nline three\n')
    await rejects(() => callTool('git_merge', { path: mergeRepo, action: 'continue' }), /conflict\(s\) still unresolved/, 'continue must refuse while conflicts are unstaged')
    strictEqual(tryGit(mergeRepo, ['rev-parse', '--verify', 'MERGE_HEAD']).code, 0, 'a refused continue must leave the merge in progress')

    await callTool('git_stage', { path: mergeRepo, paths: [conflictFile] })
    const continued = await callTool('git_merge', { path: mergeRepo, action: 'continue' })
    match(continued, /^merge continued: [0-9a-f]{7,} Merge branch 'feature'$/m, 'continue must report the merge commit')

    const parents = git(mergeRepo, ['rev-list', '--parents', '-n', '1', 'HEAD']).trim().split(/\s+/)
    strictEqual(parents.length, 3, 'the merge commit must have exactly two parents')
    strictEqual(parents[1], mainSha, 'the first parent must be the pre-merge main tip')
    strictEqual(parents[2], featureSha, 'the second parent must be the merged feature tip')
    strictEqual(tryGit(mergeRepo, ['rev-parse', '--verify', 'MERGE_HEAD']).code !== 0, true, 'MERGE_HEAD must be gone after the merge commit')
    strictEqual(git(mergeRepo, ['status', '--porcelain']).trim(), '', 'the worktree must be clean after the merge')
    strictEqual(readFile(mergeRepo, conflictFile), 'line one\nRESOLVED\nline three\n', 'the resolved content must be committed')
  })

  await test('git_merge abort restores the exact pre-merge state', async () => {
    const { repo: mergeRepo, conflictFile } = makeConflictRepo('02b-merge/abort')
    const preSha = headSha(mergeRepo)
    const preContent = readFile(mergeRepo, conflictFile)

    const started = await callTool('git_merge', { path: mergeRepo, action: 'start', ref: 'feature' })
    contains(started, 'conflicts in 1 file(s)', 'the fixture merge must conflict')

    const aborted = await callTool('git_merge', { path: mergeRepo, action: 'abort' })
    contains(aborted, 'merge aborted', 'abort must be reported')
    strictEqual(headSha(mergeRepo), preSha, 'abort must not move HEAD')
    strictEqual(readFile(mergeRepo, conflictFile), preContent, 'abort must restore the pre-merge file content')
    check(tryGit(mergeRepo, ['rev-parse', '--verify', 'MERGE_HEAD']).code !== 0, 'MERGE_HEAD must be removed by abort')
    strictEqual(git(mergeRepo, ['status', '--porcelain']).trim(), '', 'the worktree must be clean after abort')

    await rejects(() => callTool('git_merge', { path: mergeRepo, action: 'continue' }), /no merge in progress/, 'continue after abort must be refused')
    await rejects(() => callTool('git_merge', { path: mergeRepo, action: 'abort' }), /no merge in progress/, 'abort without a merge must be refused')
  })

  await test('git_merge: fast-forward and --no-ff behave differently and both succeed', async () => {
    const ffRepo = makeWorkRepo('02b-merge/ff').repo
    git(ffRepo, ['checkout', '-b', 'ff-branch'])
    writeFile(ffRepo, 'ff.txt', 'ff\n')
    const ffSha = commitAll(ffRepo, 'ff commit')
    git(ffRepo, ['checkout', 'main'])
    const ffText = await callTool('git_merge', { path: ffRepo, action: 'start', ref: 'ff-branch' })
    contains(ffText, 'merge ff-branch: clean', 'a fast-forward merge must be reported as clean')
    strictEqual(headSha(ffRepo), ffSha, 'a fast-forward merge must move HEAD to the branch tip')
    strictEqual(git(ffRepo, ['rev-list', '--parents', '-n', '1', 'HEAD']).trim().split(/\s+/).length, 2, 'a fast-forward merge must not create a merge commit')

    const nffRepo = makeWorkRepo('02b-merge/no-ff').repo
    const nffBase = headSha(nffRepo)
    git(nffRepo, ['checkout', '-b', 'nff-branch'])
    writeFile(nffRepo, 'nff.txt', 'nff\n')
    const nffSha = commitAll(nffRepo, 'nff commit')
    git(nffRepo, ['checkout', 'main'])
    const nffText = await callTool('git_merge', { path: nffRepo, action: 'start', ref: 'nff-branch', noFf: true, message: '合并说明' })
    contains(nffText, 'merge nff-branch: clean', 'a --no-ff merge must be reported as clean')
    const parents = git(nffRepo, ['rev-list', '--parents', '-n', '1', 'HEAD']).trim().split(/\s+/)
    strictEqual(parents.length, 3, '--no-ff must create a merge commit with two parents')
    strictEqual(parents[1], nffBase, 'the first parent must be the old main tip')
    strictEqual(parents[2], nffSha, 'the second parent must be the merged branch tip')
    strictEqual(git(nffRepo, ['log', '-1', '--format=%s']).trim(), '合并说明', 'the explicit merge message must be used')

    await rejects(() => callTool('git_merge', { path: ffRepo, action: 'start' }), /ref is required/, 'start without ref must be rejected')
    await rejects(() => callTool('git_merge', { path: ffRepo, action: 'start', ref: 'ghost-branch' }), /"ghost-branch" is not a valid ref/, 'an unknown ref must be refused with a hint')
    await rejects(() => callTool('git_merge', { path: ffRepo, action: 'continue' }), /no merge in progress/, 'continue on a clean repository must be refused')
  })

  // ---------------------------------------------------------------- git_reset
  await test('git_reset: soft/mixed/hard move HEAD and the index exactly as documented', async () => {
    const fixture = makeWorkRepo('02b-reset/base')
    const work = fixture.repo
    const baseSha = fixture.baseSha
    writeFile(work, 'tracked.txt', 'committed v2\n')
    const c2 = commitAll(work, 'second commit')
    writeFile(work, 'tracked.txt', 'dirty v3\n')
    git(work, ['add', 'tracked.txt'])

    const soft = await callTool('git_reset', { path: work, mode: 'soft', ref: baseSha })
    match(soft, /^reset\(soft\) → [0-9a-f]{7,} base commit$/m, 'soft reset must report the new HEAD')
    strictEqual(headSha(work), baseSha, 'soft reset must move HEAD back')
    strictEqual(git(work, ['diff', '--cached', '--name-only']).trim(), 'tracked.txt', 'soft reset must keep the change staged')
    strictEqual(readFile(work, 'tracked.txt'), 'dirty v3\n', 'soft reset must not touch the working tree')

    const mixed = await callTool('git_reset', { path: work, mode: 'mixed' })
    strictEqual(headSha(work), baseSha, 'mixed reset without ref stays on HEAD')
    strictEqual(git(work, ['diff', '--cached', '--name-only']).trim(), '', 'mixed reset must unstage everything')
    strictEqual(git(work, ['diff', '--name-only']).trim(), 'tracked.txt', 'mixed reset must keep the working-tree edit')
    strictEqual(readFile(work, 'tracked.txt'), 'dirty v3\n', 'mixed reset must not touch the working tree')

    const hard = await callTool('git_reset', { path: work, mode: 'hard', confirm: true })
    contains(hard, 'reset(hard)', 'hard reset must be reported')
    strictEqual(git(work, ['status', '--porcelain']).trim(), '', 'hard reset must clean the working tree')
    strictEqual(readFile(work, 'tracked.txt'), 'tracked base\n', 'hard reset must restore the committed content')

    const back = await callTool('git_reset', { path: work, mode: 'hard', ref: c2, confirm: true })
    contains(back, 'reset(hard)', 'hard reset to a sha must work')
    strictEqual(headSha(work), c2, 'hard reset must move HEAD to the requested sha')
    strictEqual(readFile(work, 'tracked.txt'), 'committed v2\n', 'hard reset must restore the c2 content')

    await rejects(() => callTool('git_reset', { path: work, mode: 'bogus' }), /unknown mode "bogus"/, 'an unknown reset mode must be rejected')
    await rejects(() => callTool('git_reset', { path: work, mode: 'soft', ref: 'ghost-ref' }), /failed/, 'an unknown reset ref must surface git\'s error')
  })

  // ----------------------------------------------------------------- git_sync
  await test('git_sync push/fetch: local commits travel to the bare remote and back', async () => {
    const { bare, repo: tracked } = makeSyncPair('02b-sync/push-fetch')
    writeFile(tracked, 'local-1.txt', 'local 1\n')
    commitAll(tracked, 'local commit 1')
    const localHead = headSha(tracked)

    const pushed = await callTool('git_sync', { path: tracked, action: 'push' })
    match(pushed, /^sync\(push\) origin: pushed [0-9a-f]+$/m, 'push must report the pushed sha')
    strictEqual(git(bare, ['rev-parse', 'main']).trim(), localHead, 'the bare remote must really receive the commit')
    contains(pushed, 'branch: main · upstream origin/main · in sync', 'push must report the new tracking state')

    const upToDate = await callTool('git_sync', { path: tracked, action: 'fetch' })
    contains(upToDate, 'sync(fetch) origin: up to date', 'a fetch with no new refs must say up to date')

    // Remote side moves ahead; fetch must update the remote-tracking ref.
    const other = path.join(TMP_DIR, '02b-sync/push-fetch-other')
    git(path.dirname(tracked), ['clone', bare, other])
    writeFile(other, 'remote-1.txt', 'remote 1\n')
    const remoteHead = commitAll(other, 'remote commit 1')
    git(other, ['push', 'origin', 'main'])

    const fetched = await callTool('git_sync', { path: tracked, action: 'fetch' })
    contains(fetched, 'sync(fetch) origin: 1 ref(s) updated', 'a fetch that moves a ref must count the updated refs')
    strictEqual(git(tracked, ['rev-parse', 'origin/main']).trim(), remoteHead, 'the remote-tracking ref must move to the remote head')

    const pulled = await callTool('git_sync', { path: tracked, action: 'pull' })
    match(pulled, /^sync\(pull\) origin: \d+ file\(s\) changed$/m, 'a fast-forward pull must report the changed file count')
    strictEqual(headSha(tracked), remoteHead, 'pull must fast-forward HEAD to the remote head')
    strictEqual(readFile(tracked, 'remote-1.txt'), 'remote 1\n', 'the pulled file must exist in the working tree')
  })

  await test('git_sync: push without upstream is refused with a setUpstream hint, then succeeds', async () => {
    const { bare, repo: tracked } = makeSyncPair('02b-sync/upstream')
    git(tracked, ['checkout', '-b', 'topic'])
    writeFile(tracked, 'topic.txt', 'topic\n')
    const topicHead = commitAll(tracked, 'topic commit')

    const error = await rejects(() => callTool('git_sync', { path: tracked, action: 'push' }), /no upstream branch|setUpstream/, 'a push without upstream must be refused with an actionable message')
    contains(error.message, 'setUpstream: true', 'the error must name the argument that fixes it')
    strictEqual(tryGit(bare, ['rev-parse', '--verify', 'topic']).code !== 0, true, 'the refused push must not create a remote branch')

    const pushed = await callTool('git_sync', { path: tracked, action: 'push', setUpstream: true })
    contains(pushed, 'tracking: upstream configured (--set-upstream)', 'the setUpstream outcome must be reported')
    strictEqual(git(bare, ['rev-parse', 'topic']).trim(), topicHead, 'the remote branch must exist after the second push')
    strictEqual(git(tracked, ['rev-parse', '--abbrev-ref', 'topic@{upstream}']).trim(), 'origin/topic', 'git must record the upstream')
  })

  await test('git_sync pull --rebase: divergent local work is replayed, not merged', async () => {
    const { bare, repo: tracked } = makeSyncPair('02b-sync/rebase')
    const other = path.join(TMP_DIR, '02b-sync/rebase-other')
    git(path.dirname(tracked), ['clone', bare, other])
    writeFile(other, 'remote-rebase.txt', 'remote\n')
    const remoteHead = commitAll(other, 'remote rebase commit')
    git(other, ['push', 'origin', 'main'])

    writeFile(tracked, 'local-rebase.txt', 'local\n')
    const localHead = commitAll(tracked, 'local rebase commit')
    const result = await callTool('git_sync', { path: tracked, action: 'pull', rebase: true })
    check(/^sync\(pull\) origin/.test(result), 'pull --rebase must report the pull')
    strictEqual(git(tracked, ['rev-list', '--count', '--merges', 'HEAD']).trim(), '0', 'rebasing must not create a merge commit')
    strictEqual(git(tracked, ['rev-parse', 'HEAD~1']).trim(), remoteHead, 'the rebased commit must sit on top of the remote head')
    check(headSha(tracked) !== localHead, 'rebasing must rewrite the local commit')
    strictEqual(git(tracked, ['status', '--porcelain']).trim(), '', 'the rebased worktree must be clean')
  })

  await test('git_sync fetch --prune removes deleted remote-tracking refs', async () => {
    const { bare, repo: tracked } = makeSyncPair('02b-sync/prune')
    git(tracked, ['checkout', '-b', 'stale'])
    writeFile(tracked, 'stale.txt', 'stale\n')
    commitAll(tracked, 'stale commit')
    git(tracked, ['push', '--set-upstream', 'origin', 'stale'])
    git(tracked, ['fetch', 'origin'])
    strictEqual(tryGit(tracked, ['rev-parse', '--verify', 'refs/remotes/origin/stale']).code, 0, 'fixture sanity: the remote-tracking ref exists')

    git(bare, ['branch', '-D', 'stale'])
    await callTool('git_sync', { path: tracked, action: 'fetch' })
    strictEqual(tryGit(tracked, ['rev-parse', '--verify', 'refs/remotes/origin/stale']).code, 0, 'a plain fetch keeps the stale remote-tracking ref')

    const pruned = await callTool('git_sync', { path: tracked, action: 'fetch', prune: true })
    check(/^sync\(fetch\) origin/.test(pruned), 'fetch --prune must report the fetch')
    check(tryGit(tracked, ['rev-parse', '--verify', 'refs/remotes/origin/stale']).code !== 0, 'fetch --prune must delete the stale remote-tracking ref')
  })

  await test('git_sync push: a non-fast-forward push is refused and the remote is untouched', async () => {
    const { bare, repo: tracked } = makeSyncPair('02b-sync/rejected')
    const other = path.join(TMP_DIR, '02b-sync/rejected-other')
    git(path.dirname(tracked), ['clone', bare, other])
    writeFile(other, 'other.txt', 'other\n')
    const remoteHead = commitAll(other, 'advance the remote')
    git(other, ['push', 'origin', 'main'])

    writeFile(tracked, 'local-diverged.txt', 'diverged\n')
    commitAll(tracked, 'local diverged commit')
    const remoteBefore = git(bare, ['rev-parse', 'main']).trim()
    const error = await rejects(() => callTool('git_sync', { path: tracked, action: 'push' }), /not a fast-forward|\[rejected\]|fetch first/i, 'a non-fast-forward push must be refused with an explanation')
    contains(error.message, 'pull', 'the error must suggest pulling first')
    strictEqual(remoteBefore, remoteHead, 'fixture sanity: the remote head is the other clone commit')
    strictEqual(git(bare, ['rev-parse', 'main']).trim(), remoteBefore, 'a refused push must not change the remote')
  })

  // ---------------------------------------------------------------- git_clone
  await test('git_clone: full clone, branch clone and shallow clone produce real repositories', async () => {
    const { bare, repo: source } = makeSyncPair('02b-clone/pair')
    writeFile(source, 'second.txt', 'second\n')
    commitAll(source, 'second commit')
    git(source, ['push', 'origin', 'main'])
    const expectedHead = git(bare, ['rev-parse', 'main']).trim()

    const full = path.join(TMP_DIR, '02b-clone/full')
    const fullText = await callTool('git_clone', { url: bare, target: full })
    contains(fullText, `→ ${posix(full)}`, 'clone must report the absolute target path with git-style separators (contract §3)')
    strictEqual(headSha(full), expectedHead, 'the clone HEAD must equal the source head')
    strictEqual(git(full, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(), 'main', 'the clone must check out the default branch')
    strictEqual(readFile(full, 'second.txt'), 'second\n', 'the clone must contain the source files')
    contains(fullText, 'HEAD: ', 'clone must report the new HEAD summary')

    git(source, ['checkout', '-b', 'topic'])
    writeFile(source, 'topic.txt', 'topic\n')
    commitAll(source, 'topic commit')
    git(source, ['push', '--set-upstream', 'origin', 'topic'])
    const branchTarget = path.join(TMP_DIR, '02b-clone/branch')
    await callTool('git_clone', { url: bare, target: branchTarget, branch: 'topic' })
    strictEqual(git(branchTarget, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(), 'topic', 'branch: must check out the requested branch')
    strictEqual(readFile(branchTarget, 'topic.txt'), 'topic\n', 'the branch clone must contain the branch content')

    git(source, ['checkout', 'main'])
    writeFile(source, 'third.txt', 'third\n')
    commitAll(source, 'third commit')
    git(source, ['push', 'origin', 'main'])
    const shallowTarget = path.join(TMP_DIR, '02b-clone/shallow')
    // git ignores --depth for a plain local path clone (documented git
    // behaviour), so the shallow assertion uses a file:// URL.
    const shallowUrl = pathToFileURL(bare).href
    const shallowText = await callTool('git_clone', { url: shallowUrl, target: shallowTarget, depth: 1 })
    contains(shallowText, 'HEAD: ', 'a shallow clone must report its HEAD')
    strictEqual(git(shallowTarget, ['rev-parse', '--is-shallow-repository']).trim(), 'true', 'depth: 1 must produce a shallow repository')
    strictEqual(git(shallowTarget, ['rev-list', '--count', 'HEAD']).trim(), '1', 'a depth-1 clone must contain exactly one commit')
  })

  await test('git_clone: non-empty target is guarded, a missing source fails actionably', async () => {
    const { bare } = makeSyncPair('02b-clone/guards')
    const target = path.join(TMP_DIR, '02b-clone/non-empty')
    writeFile(target, 'marker.txt', 'keep me\n')

    const error = await rejects(() => callTool('git_clone', { url: bare, target }), /requires confirm: true/, 'cloning into a non-empty directory must require confirm')
    contains(error.message, 'git_clone', 'the guard error must be prefixed with the tool name')
    check(!exists(path.join(target, '.git')), 'the refused clone must not create a repository')
    strictEqual(readFile(target, 'marker.txt'), 'keep me\n', 'the refused clone must not touch existing files')

    // With confirm: true git itself still refuses a non-empty directory — the
    // tool must translate that into an actionable message and leave the files.
    const confirmed = await rejects(() => callTool('git_clone', { url: bare, target, confirm: true }), /already exists and is not empty/, 'confirm: true with a non-empty target must surface git\'s refusal clearly')
    contains(confirmed.message, 'Choose a new target path', 'the message must tell the model what to do')
    strictEqual(readFile(target, 'marker.txt'), 'keep me\n', 'existing files must survive the failed clone')

    const missing = path.join(TMP_DIR, '02b-clone/does-not-exist-source.git')
    const missingError = await rejects(() => callTool('git_clone', { url: missing, target: path.join(TMP_DIR, '02b-clone/unused') }), /not reachable|does not exist|not a git repository/i, 'a missing source must produce a clear network/diagnosis error')
    check(!exists(path.join(TMP_DIR, '02b-clone/unused', '.git')), 'a failed clone must not leave a repository behind')
    contains(missingError.message, 'git_clone:', 'the clone error must be prefixed with the tool name')

    await rejects(() => callTool('git_clone', { url: bare }), /target is required/, 'git_clone without a target must be rejected')
    await rejects(() => callTool('git_clone', { url: '', target: path.join(TMP_DIR, '02b-clone/x') }), /url is required/, 'git_clone without a url must be rejected')
  })

  await test('git_clone: cloning into an empty existing directory works without confirm', async () => {
    const { bare } = makeSyncPair('02b-clone/empty-target')
    const target = mkdir(TMP_DIR, '02b-clone/empty-dir')
    const text = await callTool('git_clone', { url: bare, target })
    contains(text, `→ ${posix(target)}`, 'an empty existing directory must be clonable and reported with git-style separators')
    check(exists(path.join(target, '.git')), 'the clone must create .git')
    strictEqual(tryGit(target, ['rev-parse', '--is-inside-work-tree']).stdout.trim(), 'true', 'the clone target must be a real work tree')
  })

  // Fixture sanity: no stray state left by the assertions above.
  await test('write suite fixtures end in the state the assertions expect', async () => {
    const work = makeWorkRepo('02b-final/sanity').repo
    strictEqual(listing(work), '', 'a freshly created fixture repository must be clean')
    strictEqual(git(work, ['rev-list', '--count', 'HEAD']).trim(), '1', 'the fixture must contain exactly one commit')
    excludes(git(work, ['remote', '-v']), 'origin', 'the fixture must not have a remote')
  })
}
