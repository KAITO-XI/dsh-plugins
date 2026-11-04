/**
 * Deterministic repository fixtures shared by the verification suites.
 *
 * Every fixture is created under `test/tmp/` with `test/lib/env.mjs` helpers, so
 * the git identity, `core.autocrlf` and `core.quotepath` settings are fixed and
 * a run is reproducible on any machine.
 *
 * @module test/lib/fixtures
 */
import path from 'node:path'

import { TMP_DIR, commitAll, git, headSha, makeRepo, mkdir, tryGit, writeFile } from './env.mjs'

/** 100 numbered lines, so hunk headers are predictable. */
export function longFileContent(lineCount = 100) {
  return Array.from({ length: lineCount }, (_value, index) => `line ${String(index + 1).padStart(3, '0')}\n`).join('')
}

/**
 * Three-commit history with UTF-8 paths, a binary blob and a long text file.
 * @param {string} name Fixture name (directory under `test/tmp/`).
 * @returns {{ root: string, repo: string, c1: string, c2: string, c3: string, dateOf: (sha: string) => string }}
 */
export function buildHistoryRepo(name) {
  const root = mkdir(TMP_DIR, name)
  const repo = makeRepo(path.join(root, 'repo'))

  writeFile(repo, 'README.md', '# 项目说明\n\n第一行\n第二行\n第三行\n')
  writeFile(repo, 'src/app.js', 'export const value = 1\n')
  writeFile(repo, '中文目录/工具说明.txt', '工具说明第一行\n工具说明第二行\n工具说明第三行\n')
  writeFile(repo, 'docs/long.txt', longFileContent(100))
  writeFile(repo, 'assets/二进制.blob', 'BIN\u0000ARY\u0001\u0002\n')
  const c1 = commitAll(repo, '初始提交：建立项目')

  writeFile(repo, 'src/app.js', 'export const value = 2\n')
  writeFile(repo, '带 空格 的文件.txt', 'spaced file\n')
  const c2 = commitAll(repo, '第二个提交：修改 app.js 并新增带空格文件')

  const lines = longFileContent(100).split('\n')
  lines[59] = 'line 060 changed on purpose'
  writeFile(repo, 'docs/long.txt', lines.join('\n'))
  const c3 = commitAll(repo, '第三个提交：调整长文件第 60 行')
  git(repo, ['tag', 'v1.0', c2])

  return {
    root,
    repo,
    c1,
    c2,
    c3,
    dateOf: (sha) => git(repo, ['log', '-1', '--format=%ad', '--date=short', sha]).trim(),
  }
}

/**
 * Minimal one-commit repository used by the mutating-tool suites.
 * @param {string} name Fixture name.
 * @param {{ autocrlf?: boolean }} [options] Options.
 * @returns {{ root: string, repo: string, baseSha: string }}
 */
export function makeWorkRepo(name, options = {}) {
  const root = mkdir(TMP_DIR, name)
  const repo = makeRepo(path.join(root, 'repo'), { autocrlf: options.autocrlf })
  writeFile(repo, 'README.md', 'base readme\n')
  writeFile(repo, 'tracked.txt', 'tracked base\n')
  writeFile(repo, 'src/app.js', 'export const value = 1\n')
  const baseSha = commitAll(repo, 'base commit')
  return { root, repo, baseSha }
}

/**
 * Repository pair prepared for a conflicting merge between `main` and `feature`.
 * @param {string} name Fixture name.
 * @returns {{ repo: string, mainSha: string, featureSha: string, conflictFile: string }}
 */
export function makeConflictRepo(name) {
  const { repo } = makeWorkRepo(name)
  const conflictFile = 'conflict.txt'
  writeFile(repo, conflictFile, 'line one\nline two\nline three\n')
  writeFile(repo, 'ff.txt', 'ff base\n')
  commitAll(repo, 'merge base: add conflict.txt')

  git(repo, ['checkout', '-b', 'feature'])
  writeFile(repo, conflictFile, 'line one\nFEATURE SIDE\nline three\n')
  writeFile(repo, 'feature.txt', 'feature only\n')
  commitAll(repo, 'feature: 修改冲突文件')
  const featureSha = headSha(repo)

  git(repo, ['checkout', 'main'])
  writeFile(repo, conflictFile, 'line one\nMAIN SIDE\nline three\n')
  commitAll(repo, 'main: 修改冲突文件')
  const mainSha = headSha(repo)
  return { repo, mainSha, featureSha, conflictFile }
}

/**
 * Repository + local bare "remote" so fetch/pull/push are real git traffic
 * without any network dependency.
 * @param {string} name Fixture name.
 * @returns {{ root: string, bare: string, repo: string, baseSha: string }}
 */
export function makeSyncPair(name) {
  const root = mkdir(TMP_DIR, name)
  const bare = mkdir(root, 'remote.git')
  git(bare, ['init', '--bare', '-b', 'main'])

  const repo = makeRepo(path.join(root, 'repo'))
  writeFile(repo, 'tracked.txt', 'v1\n')
  writeFile(repo, 'README.md', '# sync fixture\n')
  const baseSha = commitAll(repo, 'sync base')
  git(repo, ['remote', 'add', 'origin', bare])
  git(repo, ['push', '--set-upstream', 'origin', 'main'])
  return { root, bare, repo, baseSha }
}

/**
 * Repository with an unresolved merge conflict already started by plain git
 * (used to check the tool's continue/abort contract from a real conflict state).
 * @param {string} name Fixture name.
 * @returns {{ repo: string, conflictFile: string, mainSha: string }}
 */
export function makeConflictedRepo(name) {
  const { repo, conflictFile, mainSha } = makeConflictRepo(name)
  const outcome = tryGit(repo, ['merge', 'feature'])
  if (outcome.code === 0) throw new Error(`fixture ${name}: expected the merge to conflict, but it succeeded`)
  return { repo, conflictFile, mainSha }
}
