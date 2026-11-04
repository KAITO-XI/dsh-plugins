/**
 * Suite 06 — UTF-8 / Windows encoding boundaries.
 *
 * The plugin must round-trip Chinese paths, Chinese content, Chinese authors and
 * Chinese commit messages without octal escaping (`\346\226\207`) or mojibake,
 * must keep working when the repository config sets `core.quotepath=true`, and
 * must not corrupt diffs when `core.autocrlf=true` turns working-tree line
 * endings into CRLF.
 *
 * @module test/suites/06-encoding
 */
import path from 'node:path'

import { TMP_DIR, git, makeRepo, mkdir, readFile, writeFile } from '../lib/env.mjs'
import { callTool, check, contains, equal, excludes, match, notMatch, rejects, strictEqual, test } from '../lib/harness.mjs'

/** Octal escaping git emits when core.quotepath is on. */
const OCTAL_ESCAPE = /\\[0-7]{3}/

/** Characters that indicate a decoding failure. */
const MOJIBAKE = /[\uFFFD]|ï¿½|\u00C3[\u0080-\u00BF]/

/** POSIX form for output comparisons. */
const posix = (value) => value.split(path.sep).join('/')

/** Environment without an identity override, so `-c user.name` can win. */
function envWithoutIdentity() {
  const env = { ...process.env }
  delete env.GIT_AUTHOR_NAME
  delete env.GIT_AUTHOR_EMAIL
  delete env.GIT_COMMITTER_NAME
  delete env.GIT_COMMITTER_EMAIL
  return env
}

/**
 * Build the encoding fixture: Chinese paths/content/author/message, a config
 * that requests path quoting, and a CRLF repository.
 * @returns {{ repo: string, crlfRepo: string, chineseFile: string, chineseMessage: string, chineseAuthor: string, firstSha: string }}
 */
function buildEncodingFixture() {
  const root = mkdir(TMP_DIR, '06-encoding')
  const repo = makeRepo(path.join(root, 'repo'))
  // Ask git for the worst case: quote non-ASCII paths unless the tool overrides.
  git(repo, ['config', 'core.quotepath', 'true'])

  const chineseFile = '中文目录/工具说明 文件.txt'
  const chineseMessage = '编码测试：中文提交信息 与 English'
  const chineseAuthor = '测试 作者'
  writeFile(repo, chineseFile, '第一行：中文内容\n第二行：English mixed\n')
  writeFile(repo, '中文目录/子目录/深层文件.txt', '深层内容\n')
  writeFile(repo, 'README.md', '# encoding fixture\n')

  git(repo, ['add', '-A'])
  git(
    repo,
    ['-c', `user.name=${chineseAuthor}`, '-c', 'user.email=zh-cn@example.invalid', 'commit', '-m', chineseMessage],
    envWithoutIdentity(),
  )
  const firstSha = git(repo, ['rev-parse', 'HEAD']).trim()

  // A CRLF repository: autocrlf stores LF in the index but checks out CRLF.
  const crlfRepo = makeRepo(path.join(root, 'crlf'), { autocrlf: true })
  writeFile(crlfRepo, 'crlf.txt', '第一行 CRLF\r\n第二行 CRLF\r\n')
  git(crlfRepo, ['add', '-A'])
  git(crlfRepo, ['commit', '-m', 'CRLF 初始提交'])
  writeFile(crlfRepo, 'crlf.txt', '第一行 CRLF\r\n第二行 已修改\r\n')

  return { repo, crlfRepo, chineseFile, chineseMessage, chineseAuthor, firstSha }
}

/** Suite entry point. */
export async function run() {
  const fixture = buildEncodingFixture()

  await test('git_status prints Chinese paths verbatim (no octal escape, no quoting)', async () => {
    writeFile(fixture.repo, '未跟踪的中文文件 与 空格.txt', '内容\n')
    const text = await callTool('git_status', { path: fixture.repo })
    notMatch(text, OCTAL_ESCAPE, 'git_status must not emit octal path escapes')
    notMatch(text, MOJIBAKE, 'git_status must not emit mojibake')
    // Porcelain collapses a fully untracked directory to "dir/", so the file
    // itself becomes visible once it is staged.
    contains(text, '未跟踪的中文文件 与 空格.txt', 'the untracked Chinese path must be printed verbatim')
    contains(text, `repo: ${posix(fixture.repo)}`, 'the repository path must be printed verbatim (no escaping)')
  })

  await test('git_diff prints Chinese paths and content verbatim even with core.quotepath=true', async () => {
    writeFile(fixture.repo, fixture.chineseFile, '第一行：中文内容（已修改）\n第二行：English mixed\n')
    git(fixture.repo, ['add', '-A'])
    const text = await callTool('git_diff', { path: fixture.repo, mode: 'staged' })
    notMatch(text, OCTAL_ESCAPE, 'git_diff must not emit octal path escapes')
    notMatch(text, MOJIBAKE, 'git_diff must not emit mojibake')
    contains(text, `b/${fixture.chineseFile}`, 'the patch header must contain the raw UTF-8 path')
    contains(text, '-第一行：中文内容', 'the removed Chinese line must be verbatim')
    contains(text, '+第一行：中文内容（已修改）', 'the added Chinese line must be verbatim')
    contains(text, 'diff: staged · 2 file(s) changed', 'the staged summary must count both staged files')
  })

  await test('git_log and git_show keep Chinese messages and authors intact', async () => {
    const log = await callTool('git_log', { path: fixture.repo })
    notMatch(log, OCTAL_ESCAPE, 'git_log must not emit octal escapes')
    notMatch(log, MOJIBAKE, 'git_log must not emit mojibake')
    contains(log, fixture.chineseMessage, 'the Chinese commit subject must be verbatim')
    contains(log, fixture.chineseAuthor, 'the Chinese author name must be verbatim')

    const show = await callTool('git_show', { path: fixture.repo, ref: fixture.firstSha })
    contains(show, fixture.chineseMessage, 'git_show must print the Chinese subject verbatim')
    contains(show, '第一行：中文内容', 'git_show must print the Chinese file content verbatim')
  })

  await test('git_grep matches and prints Chinese content with the exact path/line/text layout', async () => {
    const text = await callTool('git_grep', { path: fixture.repo, pattern: '深层内容' })
    notMatch(text, OCTAL_ESCAPE, 'git_grep must not emit octal escapes')
    notMatch(text, MOJIBAKE, 'git_grep must not emit mojibake')
    contains(text, 'grep: 1 match(es) for "深层内容"', 'the Chinese pattern must be echoed verbatim')
    strictEqual(text.split('\n')[1], '中文目录/子目录/深层文件.txt:1:深层内容', 'the match line must be "<path>:<line>:<text>" with the raw Chinese path')
  })

  await test('git_blame prints Chinese author, date and line text', async () => {
    const committed = await callTool('git_blame', { path: fixture.repo, file: fixture.chineseFile, ref: 'HEAD' })
    notMatch(committed, OCTAL_ESCAPE, 'git_blame must not emit octal escapes')
    notMatch(committed, MOJIBAKE, 'git_blame must not emit mojibake')
    contains(committed, fixture.chineseAuthor, 'the Chinese author must be printed verbatim')
    contains(committed, '第一行：中文内容', 'the committed Chinese line must be printed verbatim')
    match(committed.split('\n')[1], /^[0-9a-f]{8} \d{4}-\d{2}-\d{2} 测试 作者 /, 'the blame line must have the "<sha8> <date> <author> <text>" layout')

    const workingTree = await callTool('git_blame', { path: fixture.repo, file: fixture.chineseFile })
    contains(workingTree, 'Not Committed Yet', 'the uncommitted Chinese line must be flagged as working-tree blame')
    contains(workingTree, '第一行：中文内容（已修改）', 'the dirty working-tree line must be printed verbatim')
  })

  await test('git_repos and git_init echo Chinese paths without escaping', async () => {
    const chineseParent = mkdir(TMP_DIR, '06-encoding', '中文父目录')
    const nested = path.join(chineseParent, '子仓库 目录')
    const initText = await callTool('git_init', { path: nested })
    contains(initText, '子仓库 目录', 'git_init must echo the Chinese target path verbatim')
    notMatch(initText, OCTAL_ESCAPE, 'git_init must not emit octal escapes')

    const reposText = await callTool('git_repos', { root: chineseParent, maxDepth: 2 })
    notMatch(reposText, OCTAL_ESCAPE, 'git_repos must not emit octal escapes')
    notMatch(reposText, MOJIBAKE, 'git_repos must not emit mojibake')
    contains(reposText, posix(nested), 'git_repos must list the Chinese repository path verbatim')
  })

  await test('a staged Chinese path can be committed and read back byte-for-byte', async () => {
    const work = mkdir(TMP_DIR, '06-encoding', '中文提交仓库')
    git(TMP_DIR, ['init', '-b', 'main', work])
    const relative = '文档/说明 🚀.txt'
    writeFile(work, relative, '火箭内容\n')
    const staged = await callTool('git_stage', { path: work, all: true })
    contains(staged, '+ 文档/说明 🚀.txt', 'the emoji+Chinese path must be staged verbatim')
    const committed = await callTool('git_commit', { path: work, message: '提交：含 emoji 与中文的文件' })
    contains(committed, 'committed', 'the commit must succeed')
    strictEqual(git(work, ['log', '-1', '--format=%s']).trim(), '提交：含 emoji 与中文的文件', 'the Chinese+emoji subject must be stored verbatim')
    const shown = await callTool('git_show', { path: work, ref: 'HEAD', file: relative })
    strictEqual(shown, `show: HEAD · file: 文档/说明 🚀.txt\n火箭内容`, 'the file content must round-trip exactly')
  })

  await test('CRLF (core.autocrlf=true) does not corrupt diff or show output', async () => {
    const diff = await callTool('git_diff', { path: fixture.crlfRepo })
    notMatch(diff, /\r/, 'the diff must not contain raw carriage returns')
    contains(diff, 'diff: worktree · 1 file(s) changed', 'the CRLF change must be counted once')
    contains(diff, '@@ -1,2 +1,2 @@', 'the hunk header must be well formed for a two-line file')
    contains(diff, '-第二行 CRLF', 'the removed CRLF line must be normalised to a clean line')
    contains(diff, '+第二行 已修改', 'the added CRLF line must be normalised to a clean line')

    const status = await callTool('git_status', { path: fixture.crlfRepo })
    notMatch(status, /\r/, 'git_status output must not contain raw carriage returns')
    contains(status, ' M crlf.txt', 'the modified file must be reported as unstaged')

    const shown = await callTool('git_show', { path: fixture.crlfRepo, ref: 'HEAD', file: 'crlf.txt' })
    notMatch(shown, /\r/, 'git_show must return the normalised (LF) content of the committed file')
    strictEqual(shown, 'show: HEAD · file: crlf.txt\n第一行 CRLF\n第二行 CRLF', 'the committed content must be exactly the two normalised lines')
    strictEqual(readFile(fixture.crlfRepo, 'crlf.txt').includes('\r\n'), true, 'fixture sanity: the working tree really holds CRLF')
  })

  await test('no tool output contains a null byte or a lone replacement character', async () => {
    const samples = [
      await callTool('git_status', { path: fixture.repo }),
      await callTool('git_diff', { path: fixture.repo }),
      await callTool('git_log', { path: fixture.repo }),
      await callTool('git_rev_parse', { path: fixture.repo }),
    ]
    for (const [index, sample] of samples.entries()) {
      check(!sample.includes('\u0000'), `sample ${index}: tool output must never contain NUL bytes`)
      check(!MOJIBAKE.test(sample), `sample ${index}: tool output must not contain replacement characters`)
      check(sample.isWellFormed?.() !== false, `sample ${index}: tool output must be well-formed UTF-16 (no lone surrogates)`)
    }
    equal(samples.length, 4, 'four independent outputs must have been checked')
  })
}
